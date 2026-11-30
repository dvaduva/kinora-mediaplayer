# Running Kinora in Docker (QNAP, Synology, any Linux host)

The image holds the server, the web and TV UIs, and ffmpeg. It is built for `linux/amd64` and `linux/arm64` and published to `ghcr.io/dvaduva/kinora` by [.github/workflows/docker.yml](../.github/workflows/docker.yml): `:latest` and `:<version>` on every release tag, `:edge` when the workflow is run by hand.

## Settings the container needs

In a container the server has to listen on `0.0.0.0` from the first start, before the Settings page can be reached. Two environment variables take precedence over what Settings saved:

| Variable | Image default | Purpose |
|---|---|---|
| `KINORA_HOST` | `0.0.0.0` | address the server listens on |
| `KINORA_ACCESS_KEY` | – | **required**: the owner's access key. Without it the server refuses to start |
| `KINORA_DATA_DIR` | `/data` | database, posters and conversion cache; mount a volume here |
| `PORT` | `3001` | server port inside the container |
| `KINORA_MDNS` | on | set `0`: mDNS does not cross Docker's bridge network |

While they are set, the address and key fields in **Settings → Network** are read-only. The other variables in the [README](../README.md#configuration) work as well.

## QNAP with Container Station

1. Install **Container Station** from the App Center.
2. In File Station, create a folder for Kinora's data, e.g. `/share/Container/kinora`.
3. Check where your media lives (e.g. `/share/Multimedia/Movies`). The share name is the folder under `/share/`.
4. Container Station → **Applications** → **Create**, name it `kinora`, and paste [docker-compose.yml](../docker-compose.yml) with:
   - `KINORA_ACCESS_KEY` set to a long random key;
   - the left side of each media volume pointing at your shares. Mount them `:ro`: Kinora only reads media.
5. **Create**. The first start pulls the image (a few hundred MB).
6. Open `http://<nas-ip>:3001` and sign in with the key.
7. **Settings → Libraries**: add the paths **inside the container** (`/media/movies`, `/media/series`, `/media/music`), not `\\nas\...`. Add the TMDB token under **Settings → Metadata**.

TVs: open `http://<nas-ip>:3001/tv/` in the browser, or use the Tizen / webOS / Android TV app. They scan the subnet for port 3001 and find the NAS; otherwise type its address. Pair them from **Settings → Devices**.

### Updating

Container Station → the `kinora` application → **Recreate** (pull the latest image). From SSH:

```bash
docker compose pull && docker compose up -d
```

Data in `/share/Container/kinora` survives updates. Database migrations run on start.

### Which architecture does my NAS have?

The image covers both, so this only matters for transcoding speed. Over SSH: `uname -m` prints `x86_64` (Intel/AMD) or `aarch64` (ARM).

## Transcoding on a NAS

By default conversions use the CPU (`libx264`). NAS processors, ARM ones especially, convert 1080p HEVC slowly, often below real time. What helps:

- Smart TV apps play MKV, HEVC, HDR and Dolby audio **directly** (Tizen AVPlay, webOS), so the NAS only sends the file.
- Every conversion is cached, so a second viewing starts at once.
- A remux (H.264 in MKV) only copies the tracks and is cheap on any CPU.

### Hardware encoding (Intel / AMD graphics)

On an amd64 NAS whose processor has graphics (Intel Celeron/Pentium/Core, AMD with Radeon graphics), the GPU can encode H.264 through VAAPI. The image carries the drivers: `i965` for older Intel chips (e.g. the Celeron N3150 in a TS-453A, J1900, J3455, J4125), `iHD` for newer ones, Mesa for AMD. AMD Ryzen V1500B and ARM processors have no usable encoder.

1. Over SSH, check that the NAS exposes the GPU: `ls -l /dev/dri` should list `renderD128`. If it is missing, check **Control Panel → System → Hardware Resources** and turn off anything that holds the GPU exclusively.
2. In the compose file:
   ```yaml
   environment:
     KINORA_VIDEO_ENCODER: h264_vaapi
   devices:
     - /dev/dri:/dev/dri
   ```
3. Recreate the container, then check what the GPU supports:
   ```bash
   docker exec kinora vainfo --display drm --device /dev/dri/renderD128
   ```
   `VAProfileH264Main : VAEntrypointEncSlice` (or `EncSliceLP`) means H.264 encoding works.
4. Play a file that needs conversion (e.g. HEVC in a browser). Server logs (`docker logs kinora`) show ffmpeg errors if the GPU refuses it.

The GPU also decodes what it can (H.264, and HEVC 8-bit on most chips); the rest, e.g. 10-bit HEVC on a Braswell, is decoded on the CPU while the GPU still encodes. Scaling stays on the CPU.

| Variable | Default | Purpose |
|---|---|---|
| `KINORA_VIDEO_ENCODER` | `libx264` | `h264_vaapi` encodes on the GPU |
| `KINORA_VAAPI_DEVICE` | `/dev/dri/renderD128` | another render node, on a machine with several GPUs |
| `KINORA_VAAPI_DECODE` | on | `0` decodes on the CPU and only encodes on the GPU (if decoding errors show up) |

Conversions already in the cache are kept; only new ones use the GPU. **Settings → Clear conversions** starts over.

## Building it yourself

```bash
docker build -t kinora .
docker run -d --name kinora -p 3001:3001 \
  -e KINORA_ACCESS_KEY=change-me -e KINORA_MDNS=0 \
  -v /srv/kinora:/data -v /srv/media/movies:/media/movies:ro \
  kinora
```

The web and TV UIs are built on the build machine's own platform; only the server's native dependencies (better-sqlite3) are installed for the target, so `docker buildx build --platform linux/arm64` on a PC stays fast.

## Moving an existing install

Start the container with an empty data volume and add the libraries again. Library folders cannot be edited, and a database copied from another machine keeps that machine's paths: removing those libraries to fix them also removes their watch progress. Settings, TMDB token and paired TVs have to be set up again too.
