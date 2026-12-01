import { and, eq } from "drizzle-orm";
import type { ExternalRatings, MovieArtwork, MovieEdit, MovieEditField, MovieReview, MovieReviews, OwnReview, SeriesEdit, SeriesEditField } from "@kinora/shared";
import { isMovieEditField, isSeriesEditField, isStarRating, parseLockedFields, parseSeriesLockedFields } from "@kinora/shared";
import { db, parseJson } from "./db/index.js";
import { movieReviews, movies, series, seriesReviews } from "./db/schema.js";
import { isTmdbImagePath } from "./metadata/images.js";
import { fetchExternalRatings, normalizeRtSlug, type RtKind } from "./metadata/ratings.js";
import { fetchMovieArtwork, fetchMovieReviews } from "./metadata/tmdb.js";
import { getSetting, PROFILE_ID } from "./settings.js";

type MovieRow = typeof movies.$inferSelect;
type MovieChange = Partial<typeof movies.$inferInsert>;
type SeriesRow = typeof series.$inferSelect;
type SeriesChange = Partial<typeof series.$inferInsert>;

/** Columns each editable field writes; re-matching skips the columns of locked fields. */
export const FIELD_COLUMNS: Record<MovieEditField, (keyof MovieChange)[]> = {
  title: ["title"],
  sortTitle: ["sortTitle"],
  originalTitle: ["originalTitle"],
  edition: ["edition"],
  year: ["year"],
  releaseDate: ["releaseDate"],
  tagline: ["tagline"],
  overview: ["overview"],
  genres: ["genresJson"],
  directors: ["directorsJson"],
  writers: ["writersJson"],
  posterPath: ["posterPath"],
  backdropPath: ["backdropPath"],
  imdbId: ["imdbId"],
  rtSlug: ["rtSlug"],
};

/** Drops the columns of locked fields from a metadata update. */
export function withoutLocked(change: MovieChange, lockedJson: string) {
  const result = { ...change };
  for (const field of parseLockedFields(lockedJson)) {
    for (const column of FIELD_COLUMNS[field]) delete result[column];
  }
  return result;
}

export const SERIES_FIELD_COLUMNS: Record<SeriesEditField, (keyof SeriesChange)[]> = {
  title: ["title"],
  sortTitle: ["sortTitle"],
  originalTitle: ["originalTitle"],
  year: ["year"],
  overview: ["overview"],
  genres: ["genresJson"],
  creators: ["creatorsJson"],
  posterPath: ["posterPath"],
  backdropPath: ["backdropPath"],
  imdbId: ["imdbId"],
  rtSlug: ["rtSlug"],
};

/** Drops the columns of locked fields from a series metadata update. */
export function seriesWithoutLocked(change: SeriesChange, lockedJson: string) {
  const result = { ...change };
  for (const field of parseSeriesLockedFields(lockedJson)) {
    for (const column of SERIES_FIELD_COLUMNS[field]) delete result[column];
  }
  return result;
}

export class EditError extends Error {}

function optionalText(value: unknown, field: string, max = 400) {
  if (value === null) return null;
  if (typeof value !== "string") throw new EditError(`bad_${field}`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new EditError(`bad_${field}`);
  return trimmed || null;
}

function nameList(value: unknown, field: string) {
  if (!Array.isArray(value)) throw new EditError(`bad_${field}`);
  const names = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= 120);
  return [...new Set(names)].slice(0, 40);
}

/** Validates an edit from the dialog and turns it into a row update. */
export function movieChange(body: Record<string, unknown>): { change: MovieChange; ratingsStale: boolean } {
  const change: MovieChange = {};
  const edit = body as MovieEdit & Record<string, unknown>;
  if (edit.title !== undefined) {
    const title = optionalText(edit.title, "title");
    if (!title) throw new EditError("bad_title");
    change.title = title;
  }
  if (edit.sortTitle !== undefined) change.sortTitle = optionalText(edit.sortTitle, "sort_title");
  if (edit.originalTitle !== undefined) change.originalTitle = optionalText(edit.originalTitle, "original_title");
  if (edit.edition !== undefined) change.edition = optionalText(edit.edition, "edition", 80);
  if (edit.tagline !== undefined) change.tagline = optionalText(edit.tagline, "tagline");
  if (edit.overview !== undefined) change.overview = optionalText(edit.overview, "overview", 8000);
  if (edit.year !== undefined) {
    if (edit.year !== null && !(Number.isInteger(edit.year) && edit.year >= 1870 && edit.year <= 2200)) throw new EditError("bad_year");
    change.year = edit.year;
  }
  if (edit.releaseDate !== undefined) {
    const date = optionalText(edit.releaseDate, "release_date", 10);
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)))) throw new EditError("bad_release_date");
    change.releaseDate = date;
  }
  if (edit.genres !== undefined) change.genresJson = JSON.stringify(nameList(edit.genres, "genres"));
  if (edit.directors !== undefined) change.directorsJson = JSON.stringify(nameList(edit.directors, "directors"));
  if (edit.writers !== undefined) change.writersJson = JSON.stringify(nameList(edit.writers, "writers"));
  for (const field of ["posterPath", "backdropPath"] as const) {
    if (edit[field] === undefined) continue;
    const value = edit[field];
    if (value !== null && (typeof value !== "string" || !isTmdbImagePath(value))) throw new EditError(`bad_${field}`);
    change[field] = value;
  }
  let ratingsStale = false;
  if (edit.imdbId !== undefined) {
    const imdbId = optionalText(edit.imdbId, "imdb_id", 20);
    if (imdbId && !/^tt\d{5,10}$/.test(imdbId)) throw new EditError("bad_imdb_id");
    change.imdbId = imdbId;
    ratingsStale = true;
  }
  if (edit.rtSlug !== undefined) {
    const raw = optionalText(edit.rtSlug, "rt_slug", 300);
    const slug = raw ? normalizeRtSlug(raw) : null;
    if (raw && !slug) throw new EditError("bad_rt_slug");
    change.rtSlug = slug;
    ratingsStale = true;
  }
  if (edit.locked !== undefined) {
    if (!Array.isArray(edit.locked) || !edit.locked.every(isMovieEditField)) throw new EditError("bad_locked");
    change.lockedJson = JSON.stringify([...new Set(edit.locked)]);
  }
  if (ratingsStale) change.externalRatingsAt = null;
  return { change, ratingsStale };
}

/** Validates a series edit: the movie rules for the fields both share, plus creators and a "tv/…" RT page. */
export function seriesChange(body: Record<string, unknown>): SeriesChange {
  const edit = body as SeriesEdit & Record<string, unknown>;
  const unknownField = Object.keys(edit).find((key) => key !== "locked" && !isSeriesEditField(key));
  if (unknownField) throw new EditError(`bad_${unknownField}`);
  const shared: Record<string, unknown> = { ...edit };
  delete shared.creators;
  delete shared.locked;
  delete shared.rtSlug;
  const { change: common } = movieChange(shared);
  const change: SeriesChange = {};
  for (const key of ["title", "sortTitle", "originalTitle", "year", "overview", "genresJson", "posterPath", "backdropPath", "imdbId", "externalRatingsAt"] as const) {
    if (key in common) (change as Record<string, unknown>)[key] = common[key];
  }
  if (edit.rtSlug !== undefined) {
    const raw = optionalText(edit.rtSlug, "rt_slug", 300);
    const slug = raw ? normalizeRtSlug(raw, "tv") : null;
    if (raw && !slug) throw new EditError("bad_rt_slug");
    change.rtSlug = slug;
    change.externalRatingsAt = null;
  }
  if (edit.creators !== undefined) change.creatorsJson = JSON.stringify(nameList(edit.creators, "creators"));
  if (edit.locked !== undefined) {
    if (!Array.isArray(edit.locked) || !edit.locked.every(isSeriesEditField)) throw new EditError("bad_locked");
    change.lockedJson = JSON.stringify([...new Set(edit.locked)]);
  }
  return change;
}

export function updateSeries(seriesId: string, body: Record<string, unknown>) {
  if (!db.select({ id: series.id }).from(series).where(eq(series.id, seriesId)).get()) return false;
  const change = seriesChange(body);
  if (Object.keys(change).length > 0) db.update(series).set(change).where(eq(series.id, seriesId)).run();
  return true;
}

export function updateMovie(movieId: string, body: Record<string, unknown>) {
  const movie = db.select({ id: movies.id }).from(movies).where(eq(movies.id, movieId)).get();
  if (!movie) return false;
  const { change } = movieChange(body);
  if (Object.keys(change).length > 0) db.update(movies).set(change).where(eq(movies.id, movieId)).run();
  return true;
}

// ---- The profile's own review ----

function ownRow(movieId: string) {
  return db
    .select()
    .from(movieReviews)
    .where(and(eq(movieReviews.profileId, PROFILE_ID), eq(movieReviews.movieId, movieId)))
    .get();
}

export function ownReview(movieId: string): OwnReview | null {
  const row = ownRow(movieId);
  return row ? { rating: row.rating, body: row.body, updatedAt: row.updatedAt } : null;
}

export function ownSeriesReview(seriesId: string): OwnReview | null {
  const row = db
    .select()
    .from(seriesReviews)
    .where(and(eq(seriesReviews.profileId, PROFILE_ID), eq(seriesReviews.seriesId, seriesId)))
    .get();
  return row ? { rating: row.rating, body: row.body, updatedAt: row.updatedAt } : null;
}

function parseReview(body: Record<string, unknown>) {
  const rating = body.rating ?? null;
  const text = body.body ?? null;
  if (rating !== null && !isStarRating(rating)) return null;
  if (text !== null && (typeof text !== "string" || text.length > 8000)) return null;
  return { rating: rating as number | null, trimmed: typeof text === "string" ? text.trim() || null : null };
}

export function saveOwnSeriesReview(seriesId: string, body: Record<string, unknown>): OwnReview | null | "invalid" {
  if (!db.select({ id: series.id }).from(series).where(eq(series.id, seriesId)).get()) return null;
  const review = parseReview(body);
  if (!review) return "invalid";
  const { rating, trimmed } = review;
  const where = and(eq(seriesReviews.profileId, PROFILE_ID), eq(seriesReviews.seriesId, seriesId));
  if (rating === null && trimmed === null) {
    db.delete(seriesReviews).where(where).run();
    return { rating: null, body: null, updatedAt: Date.now() };
  }
  const now = Date.now();
  db.insert(seriesReviews)
    .values({ profileId: PROFILE_ID, seriesId, rating, body: trimmed, updatedAt: now })
    .onConflictDoUpdate({ target: [seriesReviews.profileId, seriesReviews.seriesId], set: { rating, body: trimmed, updatedAt: now } })
    .run();
  return { rating, body: trimmed, updatedAt: now };
}

/** Saves the rating and text; clearing both removes the review. Returns null when the movie does not exist. */
export function saveOwnReview(movieId: string, body: Record<string, unknown>): OwnReview | null | "invalid" {
  if (!db.select({ id: movies.id }).from(movies).where(eq(movies.id, movieId)).get()) return null;
  const review = parseReview(body);
  if (!review) return "invalid";
  const { rating, trimmed } = review;
  const where = and(eq(movieReviews.profileId, PROFILE_ID), eq(movieReviews.movieId, movieId));
  if (rating === null && trimmed === null) {
    db.delete(movieReviews).where(where).run();
    return { rating: null, body: null, updatedAt: Date.now() };
  }
  const now = Date.now();
  db.insert(movieReviews)
    .values({ profileId: PROFILE_ID, movieId, rating, body: trimmed, updatedAt: now })
    .onConflictDoUpdate({ target: [movieReviews.profileId, movieReviews.movieId], set: { rating, body: trimmed, updatedAt: now } })
    .run();
  return { rating, body: trimmed, updatedAt: now };
}

// ---- External ratings and reviews ----

const RATINGS_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

interface StoredRatings {
  ratings: ExternalRatings;
  rtReviews: MovieReview[];
}

const inFlight = new Map<string, Promise<StoredRatings>>();

/** A movie or series row, as far as the outside-ratings cache is concerned. */
interface RatedTitle {
  key: string;
  kind: RtKind;
  imdbId: string | null;
  tmdbId: number | null;
  rating: number | null;
  title: string;
  originalTitle: string | null;
  year: number | null;
  rtSlug: string | null;
  externalRatingsJson: string | null;
  externalRatingsAt: number | null;
  save: (json: string, at: number) => void;
}

function ratedMovie(movie: MovieRow): RatedTitle {
  return {
    ...movie,
    key: `movie:${movie.id}`,
    kind: "movie",
    save: (json, at) => db.update(movies).set({ externalRatingsJson: json, externalRatingsAt: at }).where(eq(movies.id, movie.id)).run(),
  };
}

function ratedSeries(show: SeriesRow): RatedTitle {
  return {
    ...show,
    key: `series:${show.id}`,
    kind: "tv",
    save: (json, at) => db.update(series).set({ externalRatingsJson: json, externalRatingsAt: at }).where(eq(series.id, show.id)).run(),
  };
}

function storedRatings(title: RatedTitle) {
  return parseJson<StoredRatings | null>(title.externalRatingsJson, null);
}

/** The TMDB score and OMDb setting come from the current row and settings, not from the cached lookup. */
function present(title: RatedTitle, stored: StoredRatings | null): ExternalRatings {
  const base: ExternalRatings = stored?.ratings ?? { imdb: null, rottenTomatoes: null, metacritic: null, tmdb: null, fetchedAt: null, omdbMissing: true, rtUnreadable: false };
  return {
    ...base,
    tmdb: title.tmdbId && title.rating ? { rating: title.rating, url: `https://www.themoviedb.org/${title.kind}/${title.tmdbId}` } : null,
    omdbMissing: !getSetting("omdbApiKey"),
  };
}

async function refreshRatings(title: RatedTitle): Promise<StoredRatings> {
  const running = inFlight.get(title.key);
  if (running) return running;
  const task = (async () => {
    const previous = storedRatings(title);
    const result = await fetchExternalRatings({
      kind: title.kind,
      imdbId: title.imdbId,
      tmdbId: title.tmdbId,
      tmdbRating: title.rating,
      title: title.title,
      originalTitle: title.originalTitle,
      year: title.year,
      rtSlugOverride: title.rtSlug,
      previous: previous?.ratings ?? null,
    });
    const stored: StoredRatings = { ratings: result.ratings, rtReviews: result.rtReviews.length ? result.rtReviews : previous?.rtReviews ?? [] };
    title.save(JSON.stringify(stored), Date.now());
    return stored;
  })();
  inFlight.set(title.key, task);
  try {
    return await task;
  } finally {
    inFlight.delete(title.key);
  }
}

async function ensureRatings(title: RatedTitle, force: boolean) {
  const stored = storedRatings(title);
  const fresh = title.externalRatingsAt != null && Date.now() - title.externalRatingsAt < RATINGS_MAX_AGE_MS;
  if (stored && fresh && !force) return stored;
  try {
    return await refreshRatings(title);
  } catch {
    return stored;
  }
}

export async function movieRatings(movieId: string, force = false): Promise<ExternalRatings | null> {
  const movie = db.select().from(movies).where(eq(movies.id, movieId)).get();
  if (!movie) return null;
  const title = ratedMovie(movie);
  return present(title, await ensureRatings(title, force));
}

export async function seriesRatings(seriesId: string, force = false): Promise<ExternalRatings | null> {
  const show = db.select().from(series).where(eq(series.id, seriesId)).get();
  if (!show) return null;
  const title = ratedSeries(show);
  return present(title, await ensureRatings(title, force));
}

export async function movieReviewList(movieId: string): Promise<MovieReviews | null> {
  const movie = db.select().from(movies).where(eq(movies.id, movieId)).get();
  if (!movie) return null;
  return { own: ownReview(movieId), reviews: await outsideReviews(ratedMovie(movie)) };
}

export async function seriesReviewList(seriesId: string): Promise<MovieReviews | null> {
  const show = db.select().from(series).where(eq(series.id, seriesId)).get();
  if (!show) return null;
  return { own: ownSeriesReview(seriesId), reviews: await outsideReviews(ratedSeries(show)) };
}

/** Rotten Tomatoes audience reviews (from the ratings lookup) followed by TMDB's. */
async function outsideReviews(title: RatedTitle) {
  const [stored, tmdb] = await Promise.all([
    ensureRatings(title, false),
    title.tmdbId && getSetting("tmdbReadToken") ? fetchMovieReviews(title.tmdbId, title.kind).catch(() => [] as MovieReview[]) : Promise.resolve([] as MovieReview[]),
  ]);
  return [...(stored?.rtReviews ?? []).slice(0, 20), ...tmdb.slice(0, 20)];
}

export async function movieArtwork(movieId: string): Promise<MovieArtwork | null> {
  const movie = db.select({ tmdbId: movies.tmdbId }).from(movies).where(eq(movies.id, movieId)).get();
  if (!movie) return null;
  if (!movie.tmdbId) return { posters: [], backdrops: [] };
  return fetchMovieArtwork(movie.tmdbId);
}

export async function seriesArtwork(seriesId: string): Promise<MovieArtwork | null> {
  const show = db.select({ tmdbId: series.tmdbId }).from(series).where(eq(series.id, seriesId)).get();
  if (!show) return null;
  if (!show.tmdbId) return { posters: [], backdrops: [] };
  return fetchMovieArtwork(show.tmdbId, "tv");
}
