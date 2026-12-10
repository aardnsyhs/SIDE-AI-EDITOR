# Colab fixes — Untitled0.ipynb (source_slice_15s.mp4)

> **SUPERSEDED — 2026-11-27:** perbaikan di file ini sudah masuk ke notebook v2
> (`workspace/your_files/SIDE-AI-EDITOR-Colab-v2.ipynb`, sudah diverifikasi +
> di-patch — lihat `V2_VERIFICATION.md`). File ini disimpan sebagai arsip saja;
> pakai v2 untuk run berikutnya.

Dibuat 2026-11-27 dari notebook yang di-upload Mazino + `candidate_models.py`
di `aardnsyhs/SIDE-AI-EDITOR` (main). Main agent sudah mendiagnosis masalahnya;
file ini berisi perbaikan yang bisa langsung ditempel, bukan diagnosis ulang.

## 1. Decode bug — cell 5 dan 6 (paling penting)

Cell 3 dan 5 sama-sama error:
```
TypeError: slice indices must be integers or None
generated_ids[:, inputs.input_ids.shape:]
```
`inputs.input_ids.shape` itu tuple `(1, seq_len)`, bukan int.

Cell 4 sudah benar (`shape[1]`). Cell 6 workaround-nya salah:
```python
panjang_input = len(inputs.input_ids)   # = 1, itu batch size, bukan panjang sequence
```
Akibatnya `batch_decode` mengembalikan seluruh prompt + jawaban sebagai
list Python — itulah output `['system\nYou are a helpful assistant.\nuser\n...']`
yang di-paste. `json.loads()` downstream pasti gagal.

**Ganti decode di semua cell Qwen dengan ini:**
```python
new_tokens = generated_ids[0, inputs.input_ids.shape[1]:]
output_text = vlm_processor.batch_decode(
    new_tokens.unsqueeze(0), skip_special_tokens=True
)[0]
print(output_text)
```
`[0]` penting: `batch_decode` mengembalikan list, ambil elemen pertamanya
(string), jangan simpan list-nya.

## 2. Prompt anchoring — kenapa skor 0.0 tapi layak_render true

Cell 5 menulis contoh nilai secara harfiah di dalam prompt:
```json
"skor": {"lucu": 0.0, "seru": 0.0, "romantis": 0.0}, "layak_render": true
```
Model meniru contoh itu. Jangan taruh nilai contoh — taruh placeholder
dan aturan eksplisit. Skala juga tidak konsisten: cell 3 minta 0.0–10.0,
cell 5 tidak menyebut skala sama sekali.

**Prompt pengganti cell 5 (pakai ini, bukan yang lama):**
```python
prompt = f"""Kamu adalah editor TikTok/Shorts (@side.ox) spesialis GTA V Roleplay (FiveM) Indonesia.
Analisis 5 frame ini beserta transkrip dialog: "{transkrip_penuh}"

Balas HANYA dalam JSON valid dengan persis 5 key berikut, tanpa contoh nilai:
{{
  "kategori_utama": "lucu | seru | romantis | netral",
  "skor": {{"lucu": <float 0-10>, "seru": <float 0-10>, "romantis": <float 0-10>}},
  "layak_render": <true/false>,
  "ringkasan_visual_hud": "1-2 kalimat: lokasi, aksi karakter, dan info HUD/chat PENTING yang terbaca verbatim (angka uang, nama, isi chat). Tulis 'tidak terbaca' kalau tidak ada.",
  "transkrip_bersih": "Transkrip dengan ejaan/kapitalisasi diperbaiki, JANGAN ubah kata-katanya"
}}
Aturan: layak_render = true HANYA JIKA kategori_utama != "netral" DAN skor tertinggi >= 6.0.
Kalau semua skor di bawah 6.0, layak_render harus false."""
```

Tambahan: set system role yang proper, jangan biarkan default
`"You are a helpful assistant"`:
```python
messages = [
    {"role": "system", "content": "Kamu adalah editor TikTok/Shorts (@side.ox) spesialis GTA V Roleplay FiveM Indonesia. Jawab hanya dengan JSON valid."},
    {"role": "user", "content": [{"type": "image", "image": img} for img in frames] + [{"type": "text", "text": prompt}]},
]
```

## 3. HUD hilang + transkrip "dibersihkan" tidak bisa dipercaya

- `ringkasan_visual_hud` hasil final tidak berisi angka uang, nama, isi chat,
  atau kill feed — hanya "HUD menunjukkan informasi seperti uang dan nama
  karakter". Penyebab: frame di-resize ke 640x360, teks HUD kecil tidak terbaca.
- Cell 4 malah menghalusinasi nama HUD (Grimm 3x, semua peran "freelance").

Untuk iterasi berikutnya, kirim juga crop ROI HUD resolusi penuh bersama
full frame, dan minta ekstrak verbatim, bukan ringkasan. Sampai itu ada,
Qwen **bukan** pengganti WinRT OCR — perlakukan klaim HUD-nya sebagai
untrusted. Whisper + timestamp-nya yang jadi source of truth subtitle;
Qwen hanya boleh koreksi proper noun dari allowlist: Bastian, Bonar, Batavia.

## 4. Reproducibility — cell 1

`!pip install -q -U transformers accelerate bitsandbytes qwen-vl-utils opencv-python-headless`
tanpa pin versi + tanpa `HF_TOKEN` (notebook sudah menampilkan warning
unauthenticated HF Hub). Di Colab, capture versi yang terinstal sekarang:
```python
!pip freeze | grep -iE "transformers|accelerate|bitsandbytes|qwen|opencv|torch"
```
lalu pin versi itu di `requirements-colab.txt`. Jangan `-U` tanpa pin lagi.

## 5. Yang sudah benar — jangan diubah

- Cell 2 Whisper: ekstrak audio 16kHz mono, `whisper-large-v3-turbo` fp16,
  `language: indonesian`, `return_timestamps=True`, lalu `del` model +
  `empty_cache()` sebelum load Qwen. Pola sekuensial ini tepat untuk T4 15 GB.
- Transkrip 7 chunk 0–15 dtk koheren dan cocok dengan dialog di video.

## Hasil setelah mapper (sudah dijalankan di sini)

`qwen_to_candidate.py` (stdlib only) di folder ini mem-parsing output cell 6
yang berantakan itu, lalu memetakannya ke kontrak lokal
(`CandidateHighlight` / `HighlightProposalLedger`). Output-nya
`candidates_source_slice_15s.json`, sudah tervalidasi:

- scenario `CHARACTER_INTERACTION`, window 0–15 dtk, core 10–14 dtk
  (chunk Whisper "mungkin mau culik bonar"), 7 `speech_segments` dari Whisper
- ranking_score 0.0, confidence 0.0, status `REJECTED`,
  `recomputed_layak_render: false`
- Verdict: **jangan render slice 15 dtk ini** — dialog setup di dermaga,
  belum ada aksi/tawa/klimaks. Yang tervalidasi adalah pipelinenya, bukan klipnya.

Jalankan ulang: `python3 qwen_to_candidate.py` (di Colab, ganti
`QWEN_RAW_CELL6` dengan output cell yang baru, atau import fungsinya).

## 6. Fix round 2026-12-10: pipeline heartbeat (M3) and snapshot provenance (m17)

### M3: heartbeat di progress.json

Masalah: kalau proses pipeline Colab mati tanpa menulis stage `error`,
poller desktop jalan sampai batas 60 menit. Threshold
unchanged-`updated_at` yang naif SALAH karena Qwen diam ~9 menit selama
inference.

Perbaikan (`worker/colab_pipeline.py`):
- `write_progress` selalu menulis `heartbeat_at` (ISO-8601 UTC, contoh
  `2026-12-10T11:00:00Z`) bersama `updated_at`, tetap atomic (temp +
  `os.replace`).
- `ProgressHeartbeat`: thread daemon yang menulis ulang `heartbeat_at`
  setiap 30 detik selama stage berjalan, termasuk selama inference Qwen.
  Daemon (tidak pernah menahan process exit), gagal tulis hanya di-log,
  tidak pernah menjatuhkan pipeline. `run_pipeline` dibungkus
  `_with_heartbeat` sehingga thread berhenti bersih saat selesai maupun
  error; `main()` menulis progress `error` sesudah thread berhenti.
- `refresh()` mentoleransi progress.json yang hilang, rusak, atau model
  lama tanpa `heartbeat_at` (tidak crash, field lama dipertahankan).

Catatan jujur: cell 4 notebook TIDAK di-mirror untuk heartbeat. Cell 4
hanya berisi helper ekstraksi frame (duplikat `frame_outputs` /
`extract_frame_ffmpeg` / `fill_missing_frames` dari `colab_pipeline.py`,
sudah dicek tetap sinkron: ukuran 960x540, crop HUD 40%, perintah ffmpeg
sama, assert fail-closed `len(frames) == N_FRAMES` sama). Notebook manual
tidak pernah menulis progress.json dan tidak ada poller yang membacanya,
jadi tidak ada heartbeat yang bisa di-mirror di sana. Heartbeat hanya
berlaku untuk path CLI/MCP yang menjalankan `colab_pipeline.py`.
Perilaku live di Colab UNKNOWN sampai Mazino re-test di Windows.

### m17: provenance snapshot commit

Masalah: `NOTEBOOK_COMMIT` mencatat HEAD lokal, bukan SHA snapshot yang
di-push.

Perbaikan:
- Pipeline menerima `--snapshot-commit` dan/atau env `SNAPSHOT_COMMIT`
  (`worker/colab_pipeline.py`: `resolve_snapshot_commit`,
  `resolve_commit_provenance`).
- `candidates.json` provenance mencatat `worker_commit` (tetap wajib,
  divalidasi importer), `notebook_commit` (nilai yang sama, nama
  eksplisit), `snapshot_commit` (SHA snapshot, atau `null`), dan
  `commit_provenance` (`"snapshot"` hanya bila SHA snapshot ada, kalau
  tidak `"local-head"`). Nilai yang sama juga ditulis di progress `done`.
- Notebook cell 1 mendefinisikan `SNAPSHOT_COMMIT = ""` (dengan komentar:
  isi dengan SHA sesudah push); cell 7 mencatat ketiga field di
  provenance. `worker/import_colab_transcript.py` meneruskan ketiga field
  secara eksplisit; ledger lama tanpa field snapshot mendapat
  `snapshot_commit: null` dan label `local-head`.

Batasan yang harus dibaca apa adanya: SHA snapshot hanya bisa dipercaya
bila operator benar-benar menyimpan ulang notebook dari salinan repo yang
sudah di-push lalu mengisi `SNAPSHOT_COMMIT` dengan SHA itu. Kalau tidak,
provenance tetap `local-head` saja. Di path CLI, `electron/colab/`
saat ini hanya meneruskan `--notebook-commit` dari `git rev-parse HEAD`
lokal (lihat `resolveNotebookCommit` di `colabRunner.js`); sampai sisi
Electron meneruskan `--snapshot-commit`, run CLI juga tercatat
`local-head`. Itu di luar scope file worker; jangan klaim provenance
snapshot untuk run yang tidak menyertakan SHA-nya.
