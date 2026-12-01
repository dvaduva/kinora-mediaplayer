import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { LibraryType, ScanState } from "@kinora/shared";
import { watch, type FSWatcher } from "chokidar";
import { parseFile } from "music-metadata";
import { db } from "./db/index.js";
import {
  albums,
  artists,
  episodes,
  libraries,
  mediaFiles,
  movies,
  seasons,
  series,
  subtitleAssets,
  tracks,
} from "./db/schema.js";
import { stableId } from "./id.js";
import { downloadReleaseCover, enrichAlbumMeta, searchReleases } from "./metadata/musicbrainz.js";
import { seriesWithoutLocked, withoutLocked } from "./movieExtras.js";
import { chooseMatch, fetchMovie, fetchSeason, fetchSeries, searchMovies, searchSeries } from "./metadata/tmdb.js";
import {
  AUDIO_EXTENSIONS,
  SUBTITLE_EXTENSIONS,
  VIDEO_EXTENSIONS,
  discoverExternalSubtitles,
  extensionOf,
  normalizeKey,
  parseMovieName,
  parseMusicPath,
  parseSeriesFile,
  shouldSkipDir,
  walkFiles,
  type ExternalSubtitle,
} from "./parse/names.js";
import { dataDir, isNetworkPath, pathKey } from "./paths.js";
import { probeFile, type EmbeddedSubtitle } from "./probe.js";
import { getSetting } from "./settings.js";

const states = new Map<string, ScanState>();
const running = new Set<string>();
let queue: Promise<unknown> = Promise.resolve();
const watchers: FSWatcher[] = [];
const rescanTimers: NodeJS.Timeout[] = [];

function enqueue<T>(task: () => Promise<T>) {
  const run = queue.then(task, task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const scanListeners = new Set<(libraryId: string) => void>();

/** Runs after every library scan, finished or failed (Live TV replaces programs whose files went away). */
export function onScanFinished(listener: (libraryId: string) => void) {
  scanListeners.add(listener);
  return () => scanListeners.delete(listener);
}

export function getScanState(libraryId: string): ScanState {
  return states.get(libraryId) ?? { libraryId, status: "idle", scanned: 0, matched: 0, message: null };
}

export function startScan(libraryId: string) {
  if (running.has(libraryId)) return false;
  running.add(libraryId);
  states.set(libraryId, { libraryId, status: "running", scanned: 0, matched: 0, message: null });
  void enqueue(async () => {
    try {
      await scanLibrary(libraryId);
    } catch (error) {
      const previous = getScanState(libraryId);
      states.set(libraryId, {
        libraryId,
        status: "error",
        scanned: previous.scanned,
        matched: previous.matched,
        message: error instanceof Error ? error.message : "scan_failed",
      });
    } finally {
      running.delete(libraryId);
      for (const listener of scanListeners) {
        try {
          listener(libraryId);
        } catch (error) {
          console.error(error);
        }
      }
    }
  });
  return true;
}

export function createLibrary(input: { name: string; type: LibraryType; roots: string[] }) {
  const id = randomUUID();
  db.insert(libraries)
    .values({
      id,
      name: input.name.trim(),
      type: input.type,
      roots: JSON.stringify(input.roots.map((root) => path.resolve(root.trim())).filter(Boolean)),
      createdAt: Date.now(),
    })
    .run();
  void restartWatches();
  startScan(id);
  return id;
}

export function deleteLibrary(id: string) {
  // Foreign keys cascade to titles, files, subtitles and watch progress.
  db.delete(libraries).where(eq(libraries.id, id)).run();
  states.delete(id);
  void restartWatches();
}

export async function matchMovie(movieId: string, tmdbId: number) {
  // Manual identify must not wait behind a full library scan.
  await enrichMovie(movieId, tmdbId);
}

let refreshing: Promise<void> | null = null;
let refreshAgain = false;

/**
 * Re-fetches every matched movie and series, e.g. after the metadata language changes.
 * Runs in the background, one title at a time; a second call while running queues one more pass.
 */
export function refreshAllMetadata() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      const movieRows = db.select({ id: movies.id, tmdbId: movies.tmdbId }).from(movies).where(eq(movies.matched, true)).all();
      for (const row of movieRows) {
        if (row.tmdbId == null) continue;
        try {
          await enrichMovie(row.id, row.tmdbId);
        } catch {
          // One failed title must not stop the rest; the old metadata stays.
        }
      }
      const seriesRows = db.select({ id: series.id, tmdbId: series.tmdbId }).from(series).where(eq(series.matched, true)).all();
      for (const row of seriesRows) {
        if (row.tmdbId == null) continue;
        try {
          await matchSeries(row.id, row.tmdbId);
        } catch {
          // Same as above.
        }
      }
    } while (refreshAgain);
  })().finally(() => {
    refreshing = null;
  });
}

export async function matchSeries(seriesId: string, tmdbId: number) {
  await enrichSeries(seriesId, tmdbId);
  const owned = db.select().from(episodes).where(eq(episodes.seriesId, seriesId)).all();
  const seasonsPresent = [...new Set(owned.map((episode) => episode.seasonNumber).filter((season) => season > 0))];
  // Season episode art can finish after the match response.
  void (async () => {
    for (const seasonNumber of seasonsPresent) {
      try {
        await applySeason(seriesId, tmdbId, seasonNumber);
      } catch {
        // Keep the series match even if a season refresh fails.
      }
    }
  })();
}

export async function matchAlbum(albumId: string, mbid: string) {
  const album = db.select().from(albums).where(eq(albums.id, albumId)).get();
  if (!album) throw new Error("not_found");
  const cover = album.coverPath ?? (await downloadReleaseCover(mbid, albumId));
  db.update(albums)
    .set({
      mbid,
      coverPath: cover,
      matched: true,
      overview: null,
      genresJson: "[]",
      stylesJson: "[]",
      recordLabel: null,
      rating: null,
      metaFetchedAt: null,
    })
    .where(eq(albums.id, albumId))
    .run();
  await enrichAlbumMeta(albumId);
}

// A network share is rescanned on a timer instead of being watched: polling stats every file on every
// interval, and over SMB those stats fill the libuv thread pool so static files and HLS stall for minutes.
export const NETWORK_RESCAN_MS = 15 * 60 * 1000;

function watchedExtension(type: LibraryType, extension: string) {
  if (SUBTITLE_EXTENSIONS.has(extension)) return type !== "music";
  return type === "music" ? AUDIO_EXTENSIONS.has(extension) : VIDEO_EXTENSIONS.has(extension);
}

export async function restartWatches() {
  await Promise.all(watchers.splice(0).map((watcher) => watcher.close().catch(() => undefined)));
  for (const timer of rescanTimers.splice(0)) clearInterval(timer);
  for (const library of db.select().from(libraries).all()) {
    const roots = (JSON.parse(library.roots) as string[]).filter((root) => fs.existsSync(root));
    if (roots.length === 0) continue;
    const type = library.type as LibraryType;
    if (roots.some(isNetworkPath)) {
      const timer = setInterval(() => startScan(library.id), NETWORK_RESCAN_MS);
      timer.unref();
      rescanTimers.push(timer);
    }
    const localRoots = roots.filter((root) => !isNetworkPath(root));
    if (localRoots.length === 0) continue;
    const watcher = watch(localRoots, {
      ignoreInitial: true,
      // Native recursive watches die on Windows for large or remote folders and take the process with them.
      usePolling: process.platform === "win32",
      interval: 10_000,
      binaryInterval: 10_000,
      awaitWriteFinish: { stabilityThreshold: 1500, pollInterval: 200 },
      // Only folders and media files are polled; artwork, NFOs and torrent leftovers are not.
      ignored: (file, stats) => {
        const name = path.basename(file);
        if (stats?.isDirectory()) return shouldSkipDir(name);
        if (!stats?.isFile()) return false;
        return !watchedExtension(type, extensionOf(name));
      },
    });
    let timer: NodeJS.Timeout | undefined;
    const kick = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => startScan(library.id), 1500);
    };
    watcher.on("error", (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Library watch failed for ${library.name}: ${message}`);
    });
    watcher.on("add", kick).on("change", kick).on("unlink", kick);
    watchers.push(watcher);
  }
}

function owningRoot(file: string, roots: string[]) {
  const resolved = path.resolve(file);
  return (
    roots
      .map((root) => path.resolve(root))
      .filter((root) => {
        const relative = path.relative(root, resolved);
        return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
      })
      .sort((a, b) => b.length - a.length)[0] ?? roots[0] ?? resolved
  );
}

async function scanLibrary(libraryId: string) {
  const library = db.select().from(libraries).where(eq(libraries.id, libraryId)).get();
  if (!library) throw new Error("not_found");
  const roots = JSON.parse(library.roots) as string[];
  const missingRoots = roots.filter((root) => !fs.existsSync(root));
  const seen = new Set<string>();
  let scanned = 0;
  let matched = 0;
  let errors = 0;
  const touchedSeasons = new Set<string>();
  const type = library.type as LibraryType;

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for await (const file of walkFiles(root)) {
      const extension = extensionOf(file);
      const allowed = type === "music" ? AUDIO_EXTENSIONS.has(extension) : VIDEO_EXTENSIONS.has(extension);
      if (!allowed) continue;
      seen.add(pathKey(file));
      try {
        const didMatch = await ingestFile(library.id, type, file, owningRoot(file, roots), touchedSeasons);
        if (didMatch) matched += 1;
      } catch {
        errors += 1;
      }
      scanned += 1;
      states.set(libraryId, { libraryId, status: "running", scanned, matched, message: null });
    }
  }

  for (const file of db.select().from(mediaFiles).where(eq(mediaFiles.libraryId, libraryId)).all()) {
    if (!seen.has(pathKey(file.path))) {
      db.update(mediaFiles).set({ missing: true, updatedAt: Date.now() }).where(eq(mediaFiles.id, file.id)).run();
    }
  }
  await applyTouchedSeasons(libraryId, touchedSeasons);
  deleteOrphans(libraryId);
  const message = [
    missingRoots.length ? `Folder not found: ${missingRoots.join(", ")}` : null,
    errors ? `${errors} files could not be read` : null,
  ]
    .filter(Boolean)
    .join(". ");
  states.set(libraryId, {
    libraryId,
    status: missingRoots.length === roots.length && roots.length > 0 ? "error" : "done",
    scanned,
    matched,
    message: message || null,
  });
}

async function ingestFile(libraryId: string, type: LibraryType, file: string, root: string, touchedSeasons: Set<string>) {
  const stat = await fs.promises.stat(file);
  const fileId = stableId("file", pathKey(file));
  const existing = db.select().from(mediaFiles).where(eq(mediaFiles.id, fileId)).get();
  const unchanged =
    existing && existing.size === stat.size && existing.mtime === Math.round(stat.mtimeMs) && !existing.missing;
  if (unchanged) {
    await refreshExternalSubtitles(fileId, file);
    // Files scanned before capability profiles lack the details a TV's profile checks; probe them once.
    if (type !== "music" && existing.videoInfoJson == null) {
      const probed = await probeFile(file);
      if (probed) {
        const audio = probed.audio.length > 0 ? JSON.stringify(probed.audio) : existing.audioJson;
        db.update(mediaFiles).set({ videoInfoJson: JSON.stringify(probed.info), audioJson: audio }).where(eq(mediaFiles.id, fileId)).run();
      }
    }
    if (existing.movieId) return Boolean(db.select().from(movies).where(eq(movies.id, existing.movieId)).get()?.matched);
    if (existing.episodeId) {
      const episode = db.select().from(episodes).where(eq(episodes.id, existing.episodeId)).get();
      return episode ? Boolean(db.select().from(series).where(eq(series.id, episode.seriesId)).get()?.matched) : false;
    }
    if (existing.trackId) {
      const track = db.select().from(tracks).where(eq(tracks.id, existing.trackId)).get();
      // Tracks scanned before genres were kept get theirs once ("" marks a file without one).
      if (track && track.genre == null) {
        const tags = await readTags(file);
        db.update(tracks).set({ genre: tags?.genre ?? "" }).where(eq(tracks.id, track.id)).run();
      }
      return track ? Boolean(db.select().from(albums).where(eq(albums.id, track.albumId)).get()?.matched) : false;
    }
    return false;
  }

  if (type === "music") return ingestMusic(libraryId, file, root, fileId, stat);
  const probed = await probeFile(file);
  const audio = probed?.audio ?? [];
  const now = Date.now();
  const base = {
    id: fileId,
    libraryId,
    path: path.resolve(file),
    size: stat.size,
    mtime: Math.round(stat.mtimeMs),
    container: extensionOf(file),
    duration: probed?.duration ?? null,
    videoCodec: probed?.videoCodec ?? null,
    width: probed?.width ?? null,
    height: probed?.height ?? null,
    audioJson: JSON.stringify(audio),
    videoInfoJson: probed ? JSON.stringify(probed.info) : null,
    missing: false,
    updatedAt: now,
  };

  if (type === "movie") {
    const parsed = parseMovieName(path.basename(file));
    const groupKey = parsed.year ? `${normalizeKey(parsed.title)}|${parsed.year}` : `file|${pathKey(file)}`;
    const movieId = stableId("movie", `${libraryId}|${groupKey}`);
    ensureMovie(libraryId, movieId, groupKey, parsed.title || path.basename(file), parsed.year);
    writeFile({ ...base, movieId, episodeId: null, trackId: null });
    await replaceSubtitles(fileId, file, probed?.subtitles ?? []);
    const movie = db.select().from(movies).where(eq(movies.id, movieId)).get();
    if (movie && !movie.matched && getSetting("tmdbReadToken")) {
      const hits = await searchMovies(parsed.title, parsed.year);
      const chosen = chooseMatch(parsed.title, parsed.year, hits);
      if (chosen) await enrichMovie(movieId, chosen.tmdbId);
    }
    return Boolean(db.select().from(movies).where(eq(movies.id, movieId)).get()?.matched);
  }

  const parsed = parseSeriesFile(file, root);
  const groupKey = `${normalizeKey(parsed.showTitle)}|${parsed.year ?? ""}`;
  const seriesId = stableId("series", `${libraryId}|${groupKey}`);
  ensureSeries(libraryId, seriesId, groupKey, parsed.showTitle, parsed.year);
  const episodeId =
    parsed.episode > 0
      ? stableId("episode", `${seriesId}|${parsed.season}|${parsed.episode}`)
      : stableId("episode", `${seriesId}|${pathKey(file)}`);
  ensureEpisode(seriesId, episodeId, parsed);
  writeFile({ ...base, movieId: null, episodeId, trackId: null });
  await replaceSubtitles(fileId, file, probed?.subtitles ?? []);
  let show = db.select().from(series).where(eq(series.id, seriesId)).get();
  if (show && !show.matched && getSetting("tmdbReadToken")) {
    const hits = await searchSeries(parsed.showTitle, parsed.year);
    const chosen = chooseMatch(parsed.showTitle, parsed.year, hits);
    if (chosen) {
      await enrichSeries(seriesId, chosen.tmdbId);
      show = db.select().from(series).where(eq(series.id, seriesId)).get();
    }
  }
  // Applied once the whole library is walked, so every episode of the season already exists.
  if (show?.matched && parsed.season > 0 && parsed.episode > 0) touchedSeasons.add(`${seriesId}|${parsed.season}`);
  return Boolean(show?.matched);
}

async function ingestMusic(libraryId: string, file: string, root: string, fileId: string, stat: fs.Stats) {
  const tags = await readTags(file);
  const fromPath = parseMusicPath(file, root);
  const artistName = tags?.albumArtist || tags?.artist || fromPath.artist || "Necunoscut";
  const albumTitle = tags?.album || fromPath.album || tags?.title || fromPath.title || path.basename(file);
  const weak = artistName === "Necunoscut" || (!tags?.album && !fromPath.album);
  const artistKey = normalizeKey(artistName) || "necunoscut";
  const artistId = stableId("artist", `${libraryId}|${artistKey}`);
  const groupKey = weak ? `file|${pathKey(file)}` : `${artistKey}|${normalizeKey(albumTitle)}`;
  const albumId = stableId("album", `${libraryId}|${groupKey}`);
  const trackId = stableId("track", pathKey(file));
  db.insert(artists)
    .values({ id: artistId, libraryId, name: artistName, nameKey: artistKey, mbid: null })
    .onConflictDoUpdate({ target: artists.id, set: { name: artistName, nameKey: artistKey } })
    .run();
  const existingAlbum = db.select().from(albums).where(eq(albums.id, albumId)).get();
  let cover = existingAlbum?.coverPath ?? null;
  let mbid = existingAlbum?.mbid ?? null;
  let matchedMbid: string | null = null;
  if (tags?.picture) cover = savePicture(albumId, tags.picture);
  else if (!cover && !weak) {
    try {
      const releases = await searchReleases(artistName, albumTitle);
      const chosen = releases[0];
      if (chosen) {
        cover = (await downloadReleaseCover(chosen.mbid, albumId)) ?? cover;
        mbid = chosen.mbid;
        if (chosen.mbid !== existingAlbum?.mbid) matchedMbid = chosen.mbid;
      }
    } catch {
      // Tags already identify the album. A cover lookup can fail without hiding the music.
    }
  }
  const now = Date.now();
  db.insert(albums)
    .values({
      id: albumId,
      libraryId,
      artistId,
      groupKey,
      title: albumTitle,
      year: tags?.year ?? existingAlbum?.year ?? null,
      coverPath: cover,
      mbid,
      matched: !weak,
      addedAt: existingAlbum?.addedAt ?? now,
    })
    .onConflictDoUpdate({
      target: albums.id,
      set: { title: albumTitle, year: tags?.year ?? existingAlbum?.year ?? null, coverPath: cover, mbid, matched: !weak, artistId },
    })
    .run();
  if (matchedMbid) {
    db.update(albums)
      .set({ overview: null, genresJson: "[]", stylesJson: "[]", recordLabel: null, rating: null, metaFetchedAt: null })
      .where(eq(albums.id, albumId))
      .run();
  }
  if (matchedMbid || (mbid && existingAlbum?.metaFetchedAt == null)) {
    try {
      await enrichAlbumMeta(albumId);
    } catch {
      // Metadata is optional; the album remains playable without it.
    }
  }
  db.insert(tracks)
    .values({
      id: trackId,
      albumId,
      title: tags?.title || fromPath.title || stripBase(file),
      trackNumber: tags?.trackNumber ?? fromPath.trackNumber,
      discNumber: tags?.discNumber ?? 1,
      artistName: tags?.artist || artistName,
      duration: tags?.duration ?? null,
      genre: tags?.genre ?? "",
    })
    .onConflictDoUpdate({
      target: tracks.id,
      set: {
        albumId,
        title: tags?.title || fromPath.title || stripBase(file),
        trackNumber: tags?.trackNumber ?? fromPath.trackNumber,
        discNumber: tags?.discNumber ?? 1,
        artistName: tags?.artist || artistName,
        duration: tags?.duration ?? null,
        genre: tags?.genre ?? "",
      },
    })
    .run();
  writeFile({
    id: fileId,
    libraryId,
    movieId: null,
    episodeId: null,
    trackId,
    path: path.resolve(file),
    size: stat.size,
    mtime: Math.round(stat.mtimeMs),
    container: extensionOf(file),
    duration: tags?.duration ?? null,
    videoCodec: null,
    width: null,
    height: null,
    audioJson: JSON.stringify([]),
    videoInfoJson: null,
    missing: false,
    updatedAt: now,
  });
  return !weak;
}

function stripBase(file: string) {
  return path.basename(file, path.extname(file));
}

async function readTags(file: string) {
  try {
    const data = await parseFile(file, { duration: true });
    const picture = data.common.picture?.[0];
    return {
      title: data.common.title ?? null,
      album: data.common.album ?? null,
      artist: data.common.artist ?? null,
      albumArtist: data.common.albumartist ?? null,
      year: data.common.year ?? null,
      trackNumber: data.common.track?.no ?? null,
      discNumber: data.common.disk?.no ?? null,
      genre: data.common.genre?.map((genre) => genre.trim()).find(Boolean) ?? null,
      duration: data.format.duration ?? null,
      picture: picture ? { data: Buffer.from(picture.data), format: picture.format ?? "image/jpeg" } : null,
    };
  } catch {
    return null;
  }
}

function savePicture(albumId: string, picture: { data: Buffer; format: string }) {
  const filename = `${albumId}.${picture.format.includes("png") ? "png" : "jpg"}`;
  const destination = path.join(dataDir, "cache", "covers", filename);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, picture.data);
  return `cover:${filename}`;
}

function ensureMovie(libraryId: string, movieId: string, groupKey: string, title: string, year: number | null) {
  const existing = db.select().from(movies).where(eq(movies.id, movieId)).get();
  if (!existing) {
    db.insert(movies)
      .values({
        id: movieId,
        libraryId,
        groupKey,
        tmdbId: null,
        imdbId: null,
        title,
        originalTitle: null,
        year,
        overview: null,
        tagline: null,
        runtime: null,
        releaseDate: null,
        posterPath: null,
        backdropPath: null,
        rating: null,
        genresJson: "[]",
        directorsJson: "[]",
        writersJson: "[]",
        castJson: "[]",
        stillsJson: "[]",
        similarJson: "[]",
        trailerJson: null,
        matched: false,
        addedAt: Date.now(),
      })
      .run();
    return;
  }
  if (!existing.matched) {
    const change = withoutLocked({ title, year }, existing.lockedJson);
    if (Object.keys(change).length > 0) db.update(movies).set(change).where(eq(movies.id, movieId)).run();
  }
}

function ensureSeries(libraryId: string, seriesId: string, groupKey: string, title: string, year: number | null) {
  const existing = db.select().from(series).where(eq(series.id, seriesId)).get();
  if (!existing) {
    db.insert(series)
      .values({
        id: seriesId,
        libraryId,
        groupKey,
        tmdbId: null,
        imdbId: null,
        title,
        originalTitle: null,
        year,
        overview: null,
        posterPath: null,
        backdropPath: null,
        rating: null,
        genresJson: "[]",
        creatorsJson: "[]",
        castJson: "[]",
        similarJson: "[]",
        trailerJson: null,
        matched: false,
        addedAt: Date.now(),
      })
      .run();
    return;
  }
  if (!existing.matched) {
    const change = seriesWithoutLocked({ title, year }, existing.lockedJson);
    if (Object.keys(change).length > 0) db.update(series).set(change).where(eq(series.id, seriesId)).run();
  }
}

function ensureEpisode(
  seriesId: string,
  episodeId: string,
  parsed: { season: number; episode: number; episodeTitle: string | null },
) {
  const existing = db.select().from(episodes).where(eq(episodes.id, episodeId)).get();
  const title = parsed.episodeTitle || (parsed.episode > 0 ? `Episodul ${parsed.episode}` : "Fără număr");
  if (!existing) {
    db.insert(episodes)
      .values({
        id: episodeId,
        seriesId,
        seasonNumber: parsed.season,
        episodeNumber: parsed.episode,
        title,
        overview: null,
        stillPath: null,
        runtime: null,
        airDate: null,
      })
      .run();
    return;
  }
  if (!existing.overview) {
    db.update(episodes)
      .set({ title, seasonNumber: parsed.season, episodeNumber: parsed.episode })
      .where(eq(episodes.id, episodeId))
      .run();
  }
}

function writeFile(row: typeof mediaFiles.$inferInsert) {
  db.insert(mediaFiles)
    .values(row)
    .onConflictDoUpdate({
      target: mediaFiles.id,
      set: {
        libraryId: row.libraryId,
        movieId: row.movieId,
        episodeId: row.episodeId,
        trackId: row.trackId,
        path: row.path,
        size: row.size,
        mtime: row.mtime,
        container: row.container,
        duration: row.duration,
        videoCodec: row.videoCodec,
        width: row.width,
        height: row.height,
        audioJson: row.audioJson,
        videoInfoJson: row.videoInfoJson,
        missing: false,
        updatedAt: row.updatedAt,
      },
    })
    .run();
}

async function replaceSubtitles(fileId: string, videoPath: string, embedded: EmbeddedSubtitle[]) {
  const external = await discoverExternalSubtitles(videoPath);
  db.delete(subtitleAssets).where(eq(subtitleAssets.fileId, fileId)).run();
  for (const subtitle of external) insertExternal(fileId, subtitle);
  for (const subtitle of embedded) {
    db.insert(subtitleAssets)
      .values({
        id: stableId("sub", `${fileId}|embedded|${subtitle.streamIndex}`),
        fileId,
        origin: "embedded",
        path: null,
        streamIndex: subtitle.streamIndex,
        codec: subtitle.codec,
        language: subtitle.language,
        forced: subtitle.forced,
        hearingImpaired: subtitle.hearingImpaired,
        isDefault: subtitle.isDefault,
      })
      .run();
  }
}

async function refreshExternalSubtitles(fileId: string, videoPath: string) {
  const external = await discoverExternalSubtitles(videoPath);
  db.delete(subtitleAssets)
    .where(and(eq(subtitleAssets.fileId, fileId), eq(subtitleAssets.origin, "external")))
    .run();
  for (const subtitle of external) insertExternal(fileId, subtitle);
}

function insertExternal(fileId: string, subtitle: ExternalSubtitle) {
  db.insert(subtitleAssets)
    .values({
      id: stableId("sub", `${fileId}|external|${pathKey(subtitle.path)}`),
      fileId,
      origin: "external",
      path: subtitle.path,
      streamIndex: null,
      codec: subtitle.format,
      language: subtitle.language,
      forced: subtitle.forced,
      hearingImpaired: subtitle.hearingImpaired,
      isDefault: false,
    })
    .run();
}

async function enrichMovie(movieId: string, tmdbId: number) {
  const metadata = await fetchMovie(tmdbId);
  const current = db.select({ lockedJson: movies.lockedJson, tmdbId: movies.tmdbId }).from(movies).where(eq(movies.id, movieId)).get();
  db.update(movies)
    .set(withoutLocked({
      // A different TMDB title means the cached outside scores belong to another film.
      ...(current?.tmdbId !== metadata.tmdbId ? { externalRatingsJson: null, externalRatingsAt: null } : {}),
      tmdbId: metadata.tmdbId,
      imdbId: metadata.imdbId,
      title: metadata.title,
      originalTitle: metadata.originalTitle,
      year: metadata.year,
      overview: metadata.overview,
      tagline: metadata.tagline,
      runtime: metadata.runtime,
      releaseDate: metadata.releaseDate,
      posterPath: metadata.posterPath,
      backdropPath: metadata.backdropPath,
      rating: metadata.rating,
      genresJson: JSON.stringify(metadata.genres),
      directorsJson: JSON.stringify(metadata.directors),
      writersJson: JSON.stringify(metadata.writers),
      castJson: JSON.stringify(metadata.cast),
      stillsJson: JSON.stringify(metadata.stills),
      similarJson: JSON.stringify(metadata.similar),
      trailerJson: metadata.trailer ? JSON.stringify(metadata.trailer) : null,
      matched: true,
    }, current?.lockedJson ?? "[]"))
    .where(eq(movies.id, movieId))
    .run();
}

async function enrichSeries(seriesId: string, tmdbId: number) {
  const metadata = await fetchSeries(tmdbId);
  const current = db.select({ lockedJson: series.lockedJson, tmdbId: series.tmdbId }).from(series).where(eq(series.id, seriesId)).get();
  db.update(series)
    .set(seriesWithoutLocked({
      // A different TMDB title means the cached outside scores belong to another show.
      ...(current?.tmdbId !== metadata.tmdbId ? { externalRatingsJson: null, externalRatingsAt: null } : {}),
      tmdbId: metadata.tmdbId,
      imdbId: metadata.imdbId,
      title: metadata.title,
      originalTitle: metadata.originalTitle,
      year: metadata.year,
      overview: metadata.overview,
      posterPath: metadata.posterPath,
      backdropPath: metadata.backdropPath,
      rating: metadata.rating,
      genresJson: JSON.stringify(metadata.genres),
      creatorsJson: JSON.stringify(metadata.creators),
      castJson: JSON.stringify(metadata.cast),
      similarJson: JSON.stringify(metadata.similar),
      trailerJson: metadata.trailer ? JSON.stringify(metadata.trailer) : null,
      matched: true,
    }, current?.lockedJson ?? "[]"))
    .where(eq(series.id, seriesId))
    .run();
}

/**
 * Season metadata for the seasons this scan added episodes to, plus any season of a matched
 * series whose numbered episodes never got TMDB details (healing earlier scans that applied a
 * season before all its episodes were ingested).
 */
async function applyTouchedSeasons(libraryId: string, touchedSeasons: Set<string>) {
  const pending = new Set(touchedSeasons);
  const shows = db.select().from(series).where(and(eq(series.libraryId, libraryId), eq(series.matched, true))).all();
  const tmdbIds = new Map<string, number>();
  for (const show of shows) {
    if (!show.tmdbId) continue;
    tmdbIds.set(show.id, show.tmdbId);
    for (const episode of db.select().from(episodes).where(eq(episodes.seriesId, show.id)).all()) {
      const bare = !episode.overview && !episode.stillPath && !episode.airDate;
      if (bare && episode.seasonNumber > 0 && episode.episodeNumber > 0) pending.add(`${show.id}|${episode.seasonNumber}`);
    }
  }
  for (const key of pending) {
    const separator = key.lastIndexOf("|");
    const seriesId = key.slice(0, separator);
    const tmdbId = tmdbIds.get(seriesId);
    if (!tmdbId) continue;
    try {
      await applySeason(seriesId, tmdbId, Number(key.slice(separator + 1)));
    } catch {
      // A failed season keeps the parsed titles; the next scan retries it.
    }
  }
}

async function applySeason(seriesId: string, tmdbId: number, seasonNumber: number) {
  const season = await fetchSeason(tmdbId, seasonNumber);
  const seasonId = stableId("season", `${seriesId}|${seasonNumber}`);
  db.insert(seasons)
    .values({
      id: seasonId,
      seriesId,
      seasonNumber,
      name: season.name,
      overview: season.overview,
      posterPath: season.posterPath,
    })
    .onConflictDoUpdate({
      target: seasons.id,
      set: { name: season.name, overview: season.overview, posterPath: season.posterPath },
    })
    .run();
  const owned = db
    .select()
    .from(episodes)
    .where(and(eq(episodes.seriesId, seriesId), eq(episodes.seasonNumber, seasonNumber)))
    .all();
  for (const episode of owned) {
    const remote = season.episodes.find((item) => item.episodeNumber === episode.episodeNumber);
    if (!remote || episode.episodeNumber <= 0) continue;
    db.update(episodes)
      .set({
        title: remote.title,
        overview: remote.overview,
        stillPath: remote.stillPath,
        runtime: remote.runtime,
        airDate: remote.airDate,
      })
      .where(eq(episodes.id, episode.id))
      .run();
  }
}

function deleteOrphans(libraryId: string) {
  const files = db.select().from(mediaFiles).where(eq(mediaFiles.libraryId, libraryId)).all();
  const movieIds = new Set(files.map((file) => file.movieId).filter((id): id is string => id != null));
  for (const movie of db.select().from(movies).where(eq(movies.libraryId, libraryId)).all()) {
    if (!movieIds.has(movie.id)) db.delete(movies).where(eq(movies.id, movie.id)).run();
  }
  const episodeIds = new Set(files.map((file) => file.episodeId).filter((id): id is string => id != null));
  for (const show of db.select().from(series).where(eq(series.libraryId, libraryId)).all()) {
    const showEpisodes = db.select().from(episodes).where(eq(episodes.seriesId, show.id)).all();
    if (!showEpisodes.some((episode) => episodeIds.has(episode.id))) {
      db.delete(episodes).where(eq(episodes.seriesId, show.id)).run();
      db.delete(seasons).where(eq(seasons.seriesId, show.id)).run();
      db.delete(series).where(eq(series.id, show.id)).run();
      continue;
    }
    for (const episode of showEpisodes) {
      if (!episodeIds.has(episode.id)) db.delete(episodes).where(eq(episodes.id, episode.id)).run();
    }
  }
  const trackIds = new Set(files.map((file) => file.trackId).filter((id): id is string => id != null));
  for (const album of db.select().from(albums).where(eq(albums.libraryId, libraryId)).all()) {
    const albumTracks = db.select().from(tracks).where(eq(tracks.albumId, album.id)).all();
    if (!albumTracks.some((track) => trackIds.has(track.id))) {
      db.delete(tracks).where(eq(tracks.albumId, album.id)).run();
      db.delete(albums).where(eq(albums.id, album.id)).run();
      continue;
    }
    for (const track of albumTracks) {
      if (!trackIds.has(track.id)) db.delete(tracks).where(eq(tracks.id, track.id)).run();
    }
  }
  const artistIds = new Set(db.select().from(albums).where(eq(albums.libraryId, libraryId)).all().map((album) => album.artistId));
  for (const artist of db.select().from(artists).where(eq(artists.libraryId, libraryId)).all()) {
    if (!artistIds.has(artist.id)) db.delete(artists).where(eq(artists.id, artist.id)).run();
  }
}
