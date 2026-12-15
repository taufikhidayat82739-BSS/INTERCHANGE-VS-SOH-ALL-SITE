# MINING OPS — Material Interchange & SOH All Site

Aplikasi web dashboard **Material Interchange (1–20) vs SOH All Site** yang terhubung dua arah dengan folder Google Drive (`1xYzDOwKSs7AHPKBXYSWtCiXKNqzUu-XC`) dan berjalan di **Cloudflare Workers + Workers Static Assets**.

## Fitur Utama
- **Auto-Sync Google Drive (`/api/drive/manifest` & `/api/drive/file/:id`):** Mendeteksi otomatis file terbaru (`Interchange.xlsx`, `*MB52* / *SOH*`, dan `Brand Unit.xlsx`) berdasarkan `modifiedTime`, mengunduh melalui streaming Worker, dan menyimpan cache di **IndexedDB** browser agar loading instan.
- **Deteksi Sheet Cerdas:** Otomatis mengenali sheet `Lembar1` pada `Interchange.xlsx` maupun nama sheet dinamis dari SAP MB52 & Brand Unit.
- **Upload Dua Arah (`/api/drive/upload`):** Dapat menyimpan laporan Excel hasil analisa langsung ke folder Google Drive.
- **Auto-Deploy GitHub → Cloudflare Workers:** Setiap push ke branch `main` otomatis melakukan typecheck dan deploy via `.github/workflows/deploy.yml`.

## Setup Kredensial Google Drive (Sekali Saja)
1. Buat **Google Service Account** di Google Cloud Console (aktifkan **Google Drive API**) dan unduh file JSON key-nya.
2. **Share** folder Google Drive `1xYzDOwKSs7AHPKBXYSWtCiXKNqzUu-XC` ke `client_email` Service Account tersebut (akses **Editor** agar bisa baca & simpan laporan).
3. Set secret di Cloudflare Workers:
   ```bash
   npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON
   ```
   *(Untuk pengembangan lokal, salin `.dev.vars.example` menjadi `.dev.vars` dan isi nilainya.)*

## Setup Auto-Deploy GitHub Actions
Di repository GitHub Anda (**Settings → Secrets and variables → Actions**), tambahkan:
- `CLOUDFLARE_API_TOKEN` (API Token dengan izin *Edit Cloudflare Workers*)
- `CLOUDFLARE_ACCOUNT_ID` (Account ID Cloudflare Anda)
