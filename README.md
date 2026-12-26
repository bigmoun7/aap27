# AAP27 Online — Kalender Tahunan 2027

Frontend statis (HTML/CSS/JS) untuk Kalender Tahunan 2027 dengan autentikasi dan database Supabase. Tidak ada Google Apps Script yang dipakai.

**Live:** https://bigmoun7.github.io/aap27/

## Akses

- **ADM / Penyelia** login dengan email + password. Bisa melihat kalender, memilih kelas di wilayahnya, dan memperbarui **target** serta **actual** KPI per bulan.
- **Pembimbing** login dengan InstructorID (dipetakan ke `<instructor_id>@pembimbing.aap27.local`). Hanya melihat kalender dan KPI kelasnya, tanpa editor.
- Semua pembatasan akses ditegakkan di Supabase Row Level Security, bukan hanya di tampilan.

## Struktur

| File | Fungsi |
|---|---|
| `index.html` | Shell login, editor KPI, dan panel kalender |
| `styles.css` | Tampilan aplikasi |
| `app.js` | Login, session, REST Supabase, editor KPI, pemuatan viewer |
| `config.js` | URL Supabase dan publishable key (aman untuk browser) |
| `viewer.html` | Template kalender read-only yang diisi data per kelas lewat `iframe srcdoc` |

## Development lokal

```powershell
node scripts/serve.mjs 8788
```

Buka `http://127.0.0.1:8788/`.

Skema, seed SQL, script build/verifikasi, dan akun uji lokal berada di folder `sql/`, `scripts/`, dan `.local/` yang tidak ikut dipublikasikan ke repo ini. Akun uji lokal disimpan di `.local/test-accounts.json` (tidak di-commit).

## Verifikasi

Dari folder kerja lengkap:

```powershell
node scripts/verify-api.mjs
```

Script tersebut menguji login ADM/Pembimbing, scoping kelas per wilayah, update target/actual oleh ADM, penolakan PATCH oleh Pembimbing, penolakan INSERT/DELETE, dan pemulihan nilai uji.

## Deploy

Repo ini dilayani langsung oleh GitHub Pages dari branch `main` (root). Tidak ada build step. `viewer.html` mengambil data dari Supabase saat runtime, jadi perubahan data KPI tidak memerlukan deploy ulang.
