# AP-Cloud Complete Setup Guide (Hybrid Storage: Supabase + MEGA + Google Drive)

คู่มือฉบับสมบูรณ์แบบทีละขั้นตอนสำหรับติดตั้งและตั้งค่าโปรเจกต์ **AP-Cloud** (เว็บไซต์, ฐานข้อมูล Supabase, Edge Functions, และระบบ Hybrid Storage ทั้ง **Supabase Storage**, **MEGA**, และ **Google Drive**) ให้พร้อมใช้งานจริง 100%

---

## สารบัญ
1. [ภาพรวมไฟล์ในโฟลเดอร์ `sql_setup/`](#1-ภาพรวมไฟล์ในโฟลเดอร์-sql_setup)
2. [ขั้นที่ 1: เตรียมโปรเจกต์ Supabase และเชื่อมต่อ CLI](#2-ขั้นที่-1-เตรียมโปรเจกต์-supabase-และเชื่อมต่อ-cli)
3. [ขั้นที่ 2: ตั้งค่า Frontend (`.env`)](#3-ขั้นที่-2-ตั้งค่า-frontend-env)
4. [ขั้นที่ 3: รันสคริปต์ฐานข้อมูลใน SQL Editor](#4-ขั้นที่-3-รันสคริปต์ฐานข้อมูลใน-sql-editor)
5. [ขั้นที่ 4: เตรียมพื้นที่เก็บ Storage ทั้ง 3 ตัว](#5-ขั้นที่-4-เตรียมพื้นที่เก็บ-storage-ทั้ง-3-ตัว)
6. [ขั้นที่ 5: ตั้งค่า Secrets และ Deploy Edge Functions](#6-ขั้นที่-5-ตั้งค่า-secrets-และ-deploy-edge-functions)
7. [ขั้นที่ 6: ตั้งค่าหน้าเว็บแอดมินและสิทธิ์เข้าถึง](#7-ขั้นที่-6-ตั้งค่าหน้าเว็บแอดมินและสิทธิ์เข้าถึง)
8. [ขั้นที่ 7: เช็กลิสต์ทดสอบระบบให้พร้อมใช้งาน 100%](#8-ขั้นที่-7-เช็กลิสต์ทดสอบระบบให้พร้อมใช้งาน-100)

---

## 1. ภาพรวมไฟล์ในโฟลเดอร์ `sql_setup/`

| ไฟล์ | วันที่อัปเดต | สถานะ | หน้าที่และกรณีที่ควรเลือกใช้ |
| :--- | :--- | :--- | :--- |
| **`setup_final_2026-12-06_1512.sql`** | 2026-12-06 15:12 | **LATEST / PRODUCTION** | สคริปต์ฉบับสมบูรณ์ล่าสุด รวมโครงสร้างทั้งหมดตั้งแต่วันแรก + Hybrid Storage (`Supabase` + `Google Drive` + `MEGA`) + `storage_routing` ใน DB ใช้สำหรับ **ติดตั้งใหม่ตั้งแต่ต้น** หรือ **รันซ้ำเพื่ออัปเดตระบบเดิมให้เป็นเวอร์ชันล่าสุดครบจบในไฟล์เดียว** |
| **`setup.sql`** | 2026-12-06 15:12 | **LATEST (Synced)** | ไฟล์หลักของโปรเจกต์ที่ซิงก์เนื้อหาตรงกับ `setup_final_2026-12-06_1512.sql` ทุกประการ |
| **`migration_hybrid_google_drive.sql`** | 2026-12-04 02:04 | Historical Migration | สคริปต์อัปเกรดเฉพาะส่วน Google Drive (ก่อนมี MEGA) |
| **`migration_hybrid_mega.sql`** | 2026-12-06 14:24 | Historical Migration | สคริปต์อัปเกรดเฉพาะส่วน MEGA (`mega_folder_id`, `mega_*_node_id`, `storage_provider = 'mega'`) |
| **`migration_storage_routing_db.sql`** | 2026-12-06 | Historical Migration | เพิ่มคอลัมน์ `storage_routing` (JSONB) ใน `public.app_access_settings` เพื่อให้ Edge Functions อ่านปลายทางอัปโหลดจาก DB ได้โดยตรง |
| **`rollback_hybrid_google_drive.sql`** | 2026-12-04 02:04 | Rollback | ย้อนกลับคอลัมน์ของ Google Drive *(ระวัง: ข้อมูลอ้างอิง Drive จะถูกลบ)* |
| **`setup.backup.sql`** | 2026-12-04 02:04 | Backup | สำรองโครงสร้างดั้งเดิมก่อนเริ่มทำ Hybrid Storage |

> **สรุป:** หากติดตั้งใหม่หรือต้องการอัปเดตให้ครบจบทีเดียว ให้ใช้ **`setup_final_2026-12-06_1512.sql`** (เป็นแบบ Idempotent รันซ้ำได้อย่างปลอดภัยไม่ทำลายข้อมูลเดิม)

---

## 2. ขั้นที่ 1: เตรียมโปรเจกต์ Supabase และเชื่อมต่อ CLI

1. เข้า [Supabase Dashboard](https://supabase.com/dashboard) แล้วสร้างโปรเจกต์ใหม่ (หรือเลือกโปรเจกต์เดิม)
2. ไปที่ **Project Settings → API** (หรือปุ่ม **Connect** ด้านบน) เพื่อจดค่าเหล่านี้ไว้:
   - **Project Reference ID** (ดูได้จาก URL `https://supabase.com/dashboard/project/<PROJECT_REF>` หรือใน Project Settings → General)
   - **Project URL** (`https://<PROJECT_REF>.supabase.co`)
   - **Publishable / `anon` key** (สำหรับ Frontend `.env`)
3. ติดตั้งและล็อกอิน Supabase CLI บนเครื่อง (ต้องมี Node.js หรือ Scoop/Homebrew):
   ```powershell
   supabase login
   supabase link --project-ref <YOUR_PROJECT_REF>
   ```
   *(หากถาม Database Password ให้กรอกรหัสผ่านฐานข้อมูลที่ตั้งไว้ตอนสร้างโปรเจกต์)*

---

## 3. ขั้นที่ 2: ตั้งค่า Frontend (`.env`)

ที่โฟลเดอร์รากของโปรเจกต์ (`AP-Cloud/.env`) ให้สร้างหรืออัปเดตไฟล์ `.env`:

```env
VITE_SUPABASE_URL=https://<YOUR_PROJECT_REF>.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=<YOUR_SUPABASE_ANON_OR_PUBLISHABLE_KEY>
```

> **ข้อควรระวัง:** ห้ามนำ `SUPABASE_SERVICE_ROLE_KEY`, `MEGA_PASSWORD`, หรือ `GDRIVE_PRIVATE_KEY` มาใส่ใน `.env` ของฝั่ง Frontend (ที่มีคำนำหน้า `VITE_`) เด็ดขาด

ติดตั้ง dependencies และทดสอบ build:
```powershell
npm install
npm run build
```
สำหรับรันพัฒนาในเครื่องใช้ `npm run dev` (และเมื่อ Deploy ขึ้น Vercel / Cloudflare Pages / Netlify ให้นำตัวแปร `VITE_SUPABASE_URL` และ `VITE_SUPABASE_PUBLISHABLE_KEY` ไปตั้งใน Environment Variables ของแพลตฟอร์มนั้นด้วย)

---

## 4. ขั้นที่ 3: รันสคริปต์ฐานข้อมูลใน SQL Editor

1. เปิด **Supabase Dashboard → SQL Editor → New query**
2. คัดลอกเนื้อหาทั้งหมดจากไฟล์ **`sql_setup/setup_final_2026-12-06_1512.sql`** มาวางแล้วกด **Run**
3. ตรวจสอบผลลัพธ์: ต้องขึ้น `Success` โดยไม่มี Error
4. สิ่งที่สคริปต์นี้สร้าง/อัปเดตให้โดยอัตโนมัติ:
   - ตารางหลักทั้งหมด: `repositories`, `commits`, `releases`, `repo_aliases`, `repo_commit_links`, `app_access_settings`, `device_tokens`, `repository_views`, `release_views`, `download_logs`
   - คอลัมน์ Hybrid Storage (`storage_provider`, `drive_folder_id`, `drive_*_id`, `mega_folder_id`, `mega_*_node_id`, `storage_routing`)
   - RPC Functions (`check_admin_access`, `register_or_sync_device_token`, `increment_*` ฯลฯ) และ RLS Policies
   - Storage Buckets ใน Supabase 3 ตัว:
     - `repo-storage` (Private, ไม่จำกัดขนาดไฟล์ต่อชิ้นในระดับ bucket config)
     - `updates` (Public, สำหรับ Releases/Updates)
     - `alias-jsons` (Public, จำกัด 512 KB, สำหรับ JSON Aliases)

---

## 5. ขั้นที่ 4: เตรียมพื้นที่เก็บ Storage ทั้ง 3 ตัว

### 5.1 Supabase Storage (พร้อมใช้งานทันที)
- ไม่ต้องสร้าง Bucket เพิ่ม เพราะ `setup_final_2026-12-06_1512.sql` สร้าง `repo-storage`, `updates`, และ `alias-jsons` ให้ครบแล้ว
- **ข้อควรระวัง:** แผน Free Tier มีโควตา Storage (~1 GB) และ Egress จำกัด จึงเหมาะสำหรับเก็บ Metadata, Aliases หรือใช้เป็น Fallback/Staging

---

### 5.2 MEGA (`mega-storage`)
1. สมัครหรือเตรียมบัญชี MEGA ที่ต้องการใช้เก็บไฟล์ของระบบ (แนะนำให้ใช้บัญชีเฉพาะสำหรับโปรเจกต์)
2. **สำคัญ:** ปิด **2FA (Two-Factor Authentication)** บนบัญชี MEGA ที่ใช้เชื่อมต่อ หรือใช้บัญชีที่ล็อกอินด้วย Email + Password ได้โดยตรง (`megajs` ไม่รองรับ prompt 2FA แบบ interactive)
3. เตรียมค่า 3 ตัวนี้:
   - `MEGA_EMAIL`: อีเมลบัญชี MEGA
   - `MEGA_PASSWORD`: รหัสผ่านบัญชี MEGA
   - `MEGA_ROOT_FOLDER`: ชื่อโฟลเดอร์หลักบน MEGA (ค่าเริ่มต้นคือ `AP-Cloud` — ระบบจะสร้างโฟลเดอร์นี้ให้อัตโนมัติหากยังไม่มี)
4. **ข้อควรระวัง:**
   - การดาวน์โหลด/สตรีมไฟล์จาก MEGA ผ่านหน้าเว็บและ API จะวิ่งผ่าน Edge Function `mega-storage` ดังนั้น **ยังคงใช้ Supabase Edge Function Outbound Egress** ตามปริมาณข้อมูลที่ดาวน์โหลด (แม้ไม่ได้ใช้โควตา Supabase Storage)
   - ไม่ควรใช้บัญชี MEGA เดียวกันยิงอัปโหลด/ดาวน์โหลดถี่เกินไปพร้อมกันมากๆ เพื่อหลีกเลี่ยง Rate Limit ของ MEGA

---

### 5.3 Google Drive (`gdrive-storage`) — *ตัวเลือกเสริมหากต้องการเปิดใช้*
1. ไปที่ [Google Cloud Console](https://console.cloud.google.com/) → สร้างหรือเลือก Project
2. ไปที่ **APIs & Services → Library** → ค้นหาและกด **Enable** ให้ **Google Drive API**
3. ไปที่ **IAM & Admin → Service Accounts** → กด **Create Service Account** → สร้าง Key แบบ **JSON** แล้วดาวน์โหลดไฟล์ `.json` มาเก็บไว้ (ห้าม commit ขึ้น Git)
4. เปิดไฟล์ JSON Key แล้วดึงค่า 2 ตัวนี้:
   - `client_email` → นำไปใส่เป็น `GDRIVE_SERVICE_ACCOUNT_EMAIL`
   - `private_key` → นำไปใส่เป็น `GDRIVE_PRIVATE_KEY` *(ต้องเก็บ `\n` หรือรูป PEM เต็มๆ ไว้ให้ถูกต้อง)*
5. สร้างโฟลเดอร์ปลายทางใน Google Drive (เช่น `AP-Cloud`):
   - กด **Share (แชร์)** โฟลเดอร์นั้นให้กับอีเมล `client_email` ของ Service Account โดยให้สิทธิ์เป็น **Editor**
   - คัดลอก **Folder ID** จาก URL ของโฟลเดอร์ (`https://drive.google.com/drive/folders/<FOLDER_ID>`) → นำไปใส่เป็น `GDRIVE_ROOT_FOLDER_ID`
6. **ข้อควรระวังสำคัญ (Quota):**
   - Service Account บนบัญชี Google ส่วนตัว (Free Gmail / My Drive) **ไม่มี Storage Quota ของตัวเอง** อาจเจอ error `Service Accounts do not have storage quota` เมื่ออัปโหลดไฟล์ใหม่เข้า My Drive ส่วนตัว (ควรใช้ **Shared Drive** ของ Google Workspace หรือใช้ MEGA / Supabase แทนหากไม่มี Shared Drive)

---

## 6. ขั้นที่ 5: ตั้งค่า Secrets และ Deploy Edge Functions

### 6.1 ตั้งค่า Supabase Secrets
รันคำสั่งต่อไปนี้ใน Terminal (แทนค่าให้ตรงกับบัญชีจริง):

```powershell
# เลือก default provider fallback ('mega', 'google_drive', หรือ 'supabase')
supabase secrets set STORAGE_DEFAULT_PROVIDER="mega"

# สำหรับ MEGA (จำเป็นหากใช้ MEGA)
supabase secrets set MEGA_EMAIL="your-mega@email.com" MEGA_PASSWORD="your-mega-password" MEGA_ROOT_FOLDER="AP-Cloud"

# สำหรับ Google Drive (ใส่เฉพาะเมื่อเปิดใช้ Google Drive)
supabase secrets set GDRIVE_ROOT_FOLDER_ID="your-drive-folder-id" GDRIVE_SERVICE_ACCOUNT_EMAIL="your-sa@project.iam.gserviceaccount.com" GDRIVE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
```

> **หมายเหตุ:** ค่า `SUPABASE_URL`, `SUPABASE_ANON_KEY` และ `SUPABASE_SERVICE_ROLE_KEY` ถูกฉีดเข้าสู่ Edge Functions อัตโนมัติโดยระบบ Supabase อยู่แล้ว ไม่ต้องตั้งซ้ำ

### 6.2 Deploy Edge Functions ทั้งหมด
โปรเจกต์มี Edge Functions ทั้งหมด **9 ตัว** และมี `supabase/config.toml` ที่ตั้งค่า `verify_jwt = false` ไว้ให้สำหรับ Public/Token endpoints (`latest-version`, `resolve-alias`, `repo-commit-download`, `repo-commit-upload`) อยู่แล้ว ให้ Deploy ทั้งหมดตามคำสั่งนี้:

```powershell
supabase functions deploy cleanup-chunks
supabase functions deploy gdrive-storage
supabase functions deploy latest-version
supabase functions deploy mega-storage
supabase functions deploy merge-chunks
supabase functions deploy repo-commit-download
supabase functions deploy repo-commit-upload
supabase functions deploy resolve-alias
supabase functions deploy track-analytics
```

> **เคล็ดลับ:** หาก Deploy ครบทั้ง 9 ตัวแล้ว ให้เช็กใน **Supabase Dashboard → Edge Functions** ว่าทุกฟังก์ชันขึ้นสถานะ Active และมีวันที่อัปเดตล่าสุดตรงกัน

---

## 7. ขั้นที่ 6: ตั้งค่าหน้าเว็บแอดมินและสิทธิ์เข้าถึง

1. เปิดหน้าเว็บแอป (Local หรือ Production URL) แล้วเข้าไปที่ **`/admin`**
2. **การขอสิทธิ์ Admin (Device Token):**
   - เมื่อติดตั้งใหม่ `app_access_settings.admin_access_mode` จะเป็น `allow_all` (เข้าใช้งานได้ทันทีเพื่อตั้งค่าครั้งแรก)
   - หลังตั้งค่าเสร็จ **แนะนำอย่างยิ่ง** ให้ไปที่แท็บ **Security / Access** ใน `/admin` เพื่อสร้าง/อนุมัติ `Device Token` ของเครื่องแอดมิน แล้วเปลี่ยนโหมดเป็น `device_token_required` เพื่อป้องกันบุคคลภายนอกเข้าหน้า `/admin`
3. **ตั้งค่าปลายทาง Storage (แท็บ `Database`):**
   - ไปที่แท็บ **`Database`** ใน `/admin`
   - ตรวจสอบ **Storage Routing**:
     - `Source ZIP` → เลือก `MEGA` (หรือ `Google Drive` / `Supabase`)
     - `Chunk / Main / Fresh` → เลือก `MEGA` (หรือปลายทางที่ต้องการ)
     - `Releases` → เลือก `Supabase` / `MEGA` / `Google Drive`
     - `Override Mode` → `Per-type routing` (แยกตามประเภท) หรือ `Force all to ...`
   - ค่าที่บันทึกในหน้านี้จะบันทึกลงตาราง `app_access_settings.storage_routing` ทันที ทำให้ทั้งหน้าเว็บและ Direct Upload API (`repo-commit-upload`) อ่านปลายทางเดียวกันโดยอัตโนมัติ

---

## 8. ขั้นที่ 7: เช็กลิสต์ทดสอบระบบให้พร้อมใช้งาน 100%

ทำตามลำดับนี้เพื่อยืนยันว่าทุกส่วนทำงานสมบูรณ์:

- [ ] **1. ตรวจสุขภาพ Storage (`Admin → Database`):** กดตรวจสอบสถานะการเชื่อมต่อ `MEGA` / `Google Drive` / `Supabase` ว่าไม่มี error เรื่อง Credential หรือ Folder ID
- [ ] **2. ทดสอบ Web Upload:** สร้าง Repository ทดสอบ → อัปโหลดไฟล์ผ่านหน้าเว็บ → ตรวจในแท็บ `Commit History` (สิทธิ์ Admin) ว่าขึ้นป้าย Storage Provider ตรงตามที่ตั้งไว้ (เช่น `MEGA`)
- [ ] **3. ทดสอบ Browse & Download:** เปิดดูไฟล์ใน Repository, อ่าน `README.md`, และกด Download ZIP ว่าได้ไฟล์ครบถ้วนและไม่ติด Private file (เมื่อออกโหมด Admin/เปิดจาก Incognito)
- [ ] **4. ทดสอบ Repo Commit Links:** สร้าง `Direct Upload Commit Link` และ `Direct Download Commit Link` → ทดสอบยิง Upload 1 ครั้ง แล้วตรวจว่า Commit ใหม่ไปลง `MEGA` (หรือปลายทางที่ตั้งใน Admin) จริง
- [ ] **5. ทดสอบ Releases & Aliases:** อัปโหลด Release ทดสอบ 1 รายการ และลองเรียก `latest-version` / `resolve-alias` ว่าทำงานปกติ
- [ ] **6. ล็อกสิทธิ์ Admin:** เปลี่ยน `admin_access_mode` เป็น `device_token_required` และทดสอบเปิด `/admin` จากเบราว์เซอร์อื่นว่าถูกบล็อกถูกต้อง
