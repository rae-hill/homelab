---
name: jellyfin-media-organizer
description: Batch-organize media files into the Jellyfin library on the NAS. Parses messy filenames, classifies media type (movie/TV/music/book), looks up IMDb IDs via Kagi search, renames files to Jellyfin naming conventions, and copies them to the right library directory (plus a backup drive) using parallel background jobs. Use when asked to organize, rename, sort, or move media files (mkv, mp4, flac, mp3, m4b, epub, cbz, ...) into Jellyfin, the NAS, or the media share.
metadata:
  {
    "openclaw": {
      "emoji": "🎬",
      "requires": { "bins": ["rsync"], "env": ["JELLYFIN_MOVIE_DIRECTORY"] },
    },
  }
---

# Jellyfin Media Organizer

Move media files from wherever they landed (Downloads, a staging folder) into the
Jellyfin library on the NAS, named so Jellyfin matches metadata reliably. Naming
conventions follow https://jellyfin.org/docs/general/server/media/movies/ (and the
shows/music/books siblings).

## Environment

These variables are injected by the gateway config (Nix-managed). Never hard-code paths.

| Variable                    | Purpose                               |
| --------------------------- | ------------------------------------- |
| `JELLYFIN_MOVIE_DIRECTORY`  | Movies library root on the NAS        |
| `JELLYFIN_TV_DIRECTORY`     | TV shows library root on the NAS      |
| `JELLYFIN_MUSIC_DIRECTORY`  | Music library root on the NAS         |
| `JELLYFIN_BOOK_DIRECTORY`   | Books/audiobooks/comics library root  |
| `JELLYFIN_BACKUP_DIRECTORY` | External backup drive root (optional) |

Before any copying, verify each variable you need is set **and** the directory exists
(`[ -d "$JELLYFIN_MOVIE_DIRECTORY" ]`). If a share is not mounted, tell the user and stop
that category — never invent a path. If the backup drive is unset or unmounted, proceed
with the NAS copies and clearly report the skipped backup.

## Workflow

1. **Inventory.** List the files in the source directory the user gave. Parse title /
   year / episode info from messy names: strip release tags (`_t01`, `1080p`, `x264`,
   `BluRay`, group tags, ...) and keep the human title plus `(YYYY)`.

2. **Classify** each file:
   - video ext (`mkv`, `mp4`, `avi`, `mov`) + an `SxxEyy` pattern → TV episode
   - video ext, no episode pattern → movie (default; ask the user if unsure)
   - audio ext (`flac`, `mp3`, `m4a`, `mka`, `ogg`, `wav`) → music; `m4b` → audiobook
   - `epub`/`mobi`/`azw3`/`pdf` → book; `cbz`/`cbr` → comic

3. **Fetch IMDb IDs** (movies and TV only). Use the Kagi MCP tool `kagi_search_fetch`
   with a query like `<Title> <year> imdb`. Extract the id (`tt` + 7–10 digits) from an
   `imdb.com/title/tt...` URL. If results are ambiguous (remakes, sequels), present the
   candidates and let the user choose — never guess silently. Music and books take **no**
   provider id (Jellyfin reads their embedded tags / folder layout instead).

4. **Plan.** Show the user a table: source file → type → IMDb id → destination path.
   Wait for confirmation before touching anything.

5. **Sanitize names**: remove the characters Jellyfin forbids: `< > : " / \ | ? *`.

6. **Destinations** (create parent dirs with `mkdir -p`; quote every path):
   - Movie: `$JELLYFIN_MOVIE_DIRECTORY/Title (Year) [imdbid-ttXXXXXXX]/Title (Year) [imdbid-ttXXXXXXX].ext`
     — folder-per-movie, inner file named exactly like the folder. (A flat file named
     `Title (Year) [imdbid-ttXXXXXXX].ext` directly in the library root is also valid;
     much of the existing library is flat. Prefer the folder form for new additions.)
   - TV: `$JELLYFIN_TV_DIRECTORY/Series (Year) [imdbid-ttXXXXXXX]/Season NN/Series SxxEyy - Episode Title.ext`
     — zero-padded `Season 01` (never `S01`); specials go in `Season 00`.
   - Music: `$JELLYFIN_MUSIC_DIRECTORY/Artist/Album/NN - Track.ext` — filenames are a
     fallback only (embedded tags win); keep track numbers when present.
   - Books: `$JELLYFIN_BOOK_DIRECTORY/{Books|Audiobooks|Comics}/Author/Title (Year)/…`;
     comics are `Title #NNN (Year).cbz` (use the first issue's year for a run).

7. **Copy in parallel.** Spawn one background job per file so slow SMB writes do not
   serialize. First check `[ -e "$DEST" ]`: if the target already exists, do **not**
   overwrite — stop and ask (it may be a duplicate, or a different version that belongs
   alongside as `Title (Year) [imdbid-...] - 1080p.ext` multi-version naming). Then:

   ```sh
   mkdir -p "$(dirname "$DEST")"
   nohup rsync -a "$SRC" "$DEST" >"$LOG" 2>&1 &
   ```

   Collect the PIDs, `wait`, and check each exit status plus its log.

8. **Backup copy.** After the NAS copies verify, copy each file again to the same
   relative layout under `$JELLYFIN_BACKUP_DIRECTORY` (same parallel pattern). Skip and
   say so when the variable is unset or the drive is not mounted.

9. **Verify before deleting anything.** Compare sizes (or re-run
   `rsync -an --checksum` and expect no output). Only remove source files when **both**
   the NAS and backup copies verified — and only if the user actually asked to _move_
   the files. Otherwise leave sources in place and say so.

10. **Report.** Final table: each file → destination(s), status, bytes copied; plus any
    files left untouched (unparsed names, failed lookups, collisions) and why.

## Rules

- Work only from the explicit source list; never touch unrelated files.
- Idempotent: a file already at the correct destination with the correct name is a no-op
  — report it as "already organized".
- If the title/year cannot be parsed or the IMDb lookup fails, leave the file alone and
  report it; never move a file under a guessed name.
- More than ~20 files: present the dry-run plan in chunks and confirm before copying.
