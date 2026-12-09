# SIDE-AI-EDITOR: Colab MCP di dalam aplikasi

Status: spec, 2026-12-09. Keputusan Mazino: bangun dulu semuanya; MCP tinggal di aplikasi, bukan di Muse.

## 1. Tujuan

Menghapus semua langkah manual antara "VOD diimpor di aplikasi" dan "kandidat muncul di Highlight Review".

Alur sekarang (manual, terbukti 2026-12-09): slice di Drive -> buka notebook di browser -> Run All -> unduh output dari Drive -> `merge_colab_candidates.py` -> `import_colab_transcript.py --job-dir ...` -> buka Highlight Review.

Alur target: impor VOD di aplikasi -> klik "Analisis di Colab" -> aplikasi yang bikin runtime T4 lewat MCP, upload slice, jalanin pipeline, pantau sampai selesai, unduh hasil, lalu jalankan merge dan import sendiri di dalam. Kandidat langsung muncul di Highlight Review, status PENDING, lengkap dengan kartu subtitle.

Yang TIDAK berubah: review manusia sebelum render, 7 gate QA, render lokal, Plane 1 lokal tetap ada sebagai fallback.

## 2. Kenapa tetap file, bukan database

Keputusan arsitektur: tidak ada database. Kontrak file yang sudah terbukti dipertahankan apa adanya.

1. Aplikasi sudah file-based end-to-end. Review UI membaca `candidate_highlights.json` dan `review_state.json` dari `%APPDATA%\side-ai-video-editor\side-editor\vod-analysis\<jobId>`. Database berarti sumber kebenaran kedua, atau migrasi total lapisan penyimpanan aplikasi. Itu rewrite, bukan fitur.
2. Datanya kecil. Satu kandidat 180 detik = 351 kata, 88 kartu. Satu VOD 4 jam, 80 slice = puluhan ribu kata. JSON menangani ini dengan mudah. Database menyelesaikan masalah skala yang tidak ada.
3. Merge dan import sudah punya semantik file yang benar: validasi fail-closed, tulis atomik (.tmp + os.replace), guard penolakan import ganda, provenance. Memindahkan itu ke database berarti menulis ulang semua guard sebagai transaksi dan constraint.
4. Colab menulis langsung ke database berarti notebook memegang kredensial database. Itu secret di dalam notebook, plus akses jaringan ke database. File handoff membuat Colab stateless dan tanpa kredensial: dia hanya menulis file.
5. File bisa diperiksa dan diperbaiki. Kalau ada yang salah, Mazino bisa buka `candidates.json` dan lihat isinya, lalu ulangi merge/import. Baris database yang rusak butuh query untuk didiagnosis.
6. Database memberi konkurensi dan query lintas job. Aplikasi ini satu pengguna, satu mesin, job berurutan. Tidak ada yang butuh itu.

Database dipertimbangkan lagi hanya kalau: aplikasi jadi multi-user, ada dashboard cloud, atau ada ribuan kandidat yang perlu di-query. Tidak satu pun berlaku sekarang.

## 3. Arsitektur

Modul baru di proses main Electron, misalnya `electron/colab/`:

### 3.1 MCP client

- SDK TypeScript resmi (`@modelcontextprotocol/sdk`), transport Streamable HTTP ke `https://colaboratory.googleapis.com/mcp`.
- Tool yang dipakai: `list_runtime_specs`, `list_runtimes`, `create_runtime`, `create_session`, `execute_code`, `get_runtime`, `delete_session`, `delete_runtime`. Tidak ada tool lain.
- Referensi resmi: `https://developers.google.com/colab/api/reference/mcp`.

### 3.2 OAuth (setup sekali oleh Mazino)

- Google Cloud project dengan Colab API dinyalakan, OAuth client ID tipe desktop, consent screen.
- Scope: `https://www.googleapis.com/auth/colaboratory`.
- Alur auth code dengan redirect loopback (`http://127.0.0.1:<port>`); fallback tempel kode manual kalau loopback diblokir.
- Token akses + refresh disimpan di `safeStorage` Electron, refresh otomatis. Token tidak pernah ditulis ke file biasa atau log.

### 3.3 Lifecycle runtime

- `list_runtimes` dulu: pakai ulang runtime T4 idle kalau ada, jangan bikin baru tiap slice.
- Kalau tidak ada: `create_runtime` dengan spec T4 dari `list_runtime_specs`.
- `create_session` per job analisis. Tutup dengan `delete_session` setelah selesai.
- Runtime dihapus setelah idle (misal 10 menit) atau saat aplikasi ditutup. Jangan biarkan runtime menggantung dan memakan kuota.

### 3.4 Eksekusi pipeline (tanpa Drive mount)

Notebook sekarang membaca video dari Drive dan menulis output ke Drive. Runtime API tidak bisa klik mount Drive seperti di browser, jadi handoff diganti:

- Upload slice ke runtime lewat Contents API (`PUT {url}/api/contents/content/<nama-file>`, header `X-Colab-Runtime-Proxy-Token` dari `connectionInfo`).
- `VIDEO_PATH` jadi `/content/<nama-file>`, `OUTPUT_DIR` jadi `/content/output`.
- Kode pipeline diekstrak dari notebook ke script Python berversi di repo (misal `worker/colab_pipeline.py`), bukan mengeksekusi sel `.ipynb` satu per satu. Notebook `.ipynb` tetap dipertahankan untuk debugging interaktif. Script ini yang di-upload dan dijalankan.
- Cell 2 (`%pip install`) tidak perlu restart kernel di jalur ini: instalasi jalan sebelum import apa pun, dalam satu session yang sama.
- Output yang sama persis: `candidates.json`, `whisper.json`, `qwen_raw.json`, `.done`. Kontrak file tidak berubah.

### 3.5 Pola jalan di latar + pantau

- `execute_code` dipotong setelah 600 detik oleh server, dan client MCP tidak boleh menggantung lama. Jadi pipeline dijalankan sebagai proses latar di runtime (`nohup python colab_pipeline.py ... &`), satu call `execute_code` yang langsung kembali.
- Aplikasi memantau dengan call `execute_code` pendek berkala: cek `.done`, baca file progres kalau ada.
- Kalau call putus (DEADLINE_EXCEEDED), pasang ulang dengan `executionId` yang sama, jangan jalankan ulang dari awal.

### 3.6 Unduh hasil

- `get_runtime` memberi `connectionInfo` (URL + token, kedaluwarsa ~1 jam, refresh lewat `get_runtime` lagi).
- Unduh lewat `GET {url}/files/content/output/candidates.json` (dan `whisper.json`, `qwen_raw.json`) dengan header token. Jangan lewatkan byte file lewat tool call MCP.

### 3.7 Merge + import internal

- Proses main men-spawn `python worker/merge_colab_candidates.py` dan `python worker/import_colab_transcript.py` sebagai child process. Pola ini sudah ada: `electron/main.js` men-spawn `ffprobe` dan `ffmpeg` dengan `child_process.spawn`.
- Job dir tidak perlu ditebak: aplikasi sudah tahu job dir VOD itu karena dia yang membuatnya. Ini menghilangkan seluruh masalah penamaan `job_vod_*` yang dialami 2026-12-09.
- Validasi, guard import ganda, dan provenance dari importer dipakai apa adanya, tanpa perubahan.

### 3.8 UI progres dan error

Status yang terlihat: menghubungkan, membuat runtime, mengunggah, transkripsi, analisis, mengunduh, mengimpor, selesai.

Error yang harus ditangani dengan pesan jelas, bukan crash:

- `FAILED_PRECONDITION` (tidak ada kapasitas T4 / kuota habis): tawarkan coba lagi nanti, atau fallback ke notebook browser manual.
- `RESOURCE_EXHAUSTED` (rate limit): backoff dan coba lagi otomatis sekali.
- Crash RAM di runtime: buat runtime baru sekali, ulangi dari awal.
- Token kedaluwarsa: refresh otomatis; kalau refresh gagal, minta login ulang.

## 4. Kriteria terima

1. Slice 180 detik end-to-end tanpa menyentuh browser, Drive, atau CLI: kandidat `colab-subslice_180s-001` muncul di Highlight Review, status PENDING, 19 segmen, 351 kata, 88 kartu.
2. Kegagalan kuota/kapasitas menampilkan pesan jelas plus tombol coba lagi, bukan layar kosong.
3. Token refresh bekerja tanpa login ulang tiap sesi.
4. Runtime dibersihkan setelah selesai (tidak ada runtime menggantung di `list_runtimes`).
5. Import ganda ke job yang sama tetap ditolak importer seperti sekarang.

## 5. Risiko

- API Colab masih v1beta dan baru diumumkan (Nov 2026). Nama tool dan perilaku bisa berubah; kunci versi dan bungkus pemanggilan di satu modul supaya perubahannya lokal.
- Kuota T4 gratis tetap berlaku. MCP tidak menambah kuota.
- Setup OAuth pertama kali adalah gesekan satu kali: Cloud project, consent screen, client ID. Tanpa itu aplikasi tidak bisa bicara ke Colab sama sekali.
- Pengujian butuh akun Google + Colab Mazino yang asli. Tidak bisa diuji penuh di VM Linux.

## 6. Urutan bangun

1. MCP di dalam aplikasi (spec ini).
2. Hook 1,5 detik (Tape 022). Default yang diajukan: Qwen membuat draf `hook_text` per kandidat, Mazino edit di Highlight Review. Menunggu konfirmasi Mazino atas default ini.
3. Tiga mode render: mode 1 dialog biasa (gaya sekarang, baseline), mode 2 apipi/bucin (spec menunggu analisis video contoh, browser task berjalan), mode 3 cinematic + lirik lagu (lagu contoh "Training Season" - Dua Lipa, lirik kata-per-kata besar di tengah frame, letterbox + blur bands, tanpa caption dialog).

Pembangunan disarankan oleh Antigravity di Windows, karena dia bisa menguji OAuth, spawn Python, dan Electron end-to-end dalam satu putaran. Muse mengaudit branch hasilnya seperti pola kerja UI sebelumnya.
