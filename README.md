# Mobile CI/CD & OTA Distribution

Kho quản trị **CI/CD tập trung** và **OTA App Distribution** cho các dự án Mobile (React Native / Expo).  
Toàn bộ workflow build, ký số, phân phối OTA/Store và quy tắc bảo vệ nhánh được quản lý tập trung tại đây; các repo ứng dụng chỉ cần gọi lại qua Reusable Workflow.

---

## 1. Cấu trúc thư mục

```text
mobile-cicd-admin/
├── .github/workflows/
│   ├── master-pipeline.yml        # Reusable Workflow chính (CI, Build Android/iOS, OTA, Store, Notify)
│   └── cicd-init-healthcheck.yml  # Workflow kiểm tra cấu hình CI/CD
├── configs/
│   ├── Makefile                   # Lệnh build/upload/release-tag dùng chung
│   ├── android/fastlane/Fastfile  # Lane Fastlane cho Android
│   ├── ios/fastlane/Fastfile      # Lane Fastlane cho iOS
│   ├── Dangerfile.ts              # Quy tắc review PR tự động
│   └── src/featureFlags.js        # Feature Flag (DJB2 bucketing + Kill-Switch)
├── ota-distribution/
│   ├── server/                    # Express OTA Server (API Key auth + S3 DB sync)
│   ├── web/public/                # Giao diện Web Portal & trang cài đặt QR
│   └── scripts/                   # CLI upload build & đẩy JS bundle lên S3
├── scripts/notify-telegram.sh     # Script gửi thông báo Telegram
├── setup-github-rules.sh          # Script tự tạo Teams, Environments (Dual Approval) & Rulesets
├── init-cicd.sh                   # CLI khởi tạo & kiểm tra nhanh dự án
└── render.yaml                    # Cấu hình deploy OTA Server lên Render
```

---

## 2. Luồng hoạt động tự động

| Sự kiện Git | Môi trường | Pipeline thực hiện |
| :--- | :--- | :--- |
| **Pull Request** (`main`, `dev`) | — | ESLint, TypeScript, Unit Test + quét secret bằng Gitleaks |
| **Push `dev`** (hoặc nhánh khác) | `development` | CI → Build Android APK/AAB → Đẩy OTA & S3 → Gửi thông báo |
| **Push `main`** | `staging` | CI → Build Android APK/AAB → Đẩy OTA & S3 → Gửi thông báo |
| **Push Tag `v*.*.*`** | `production` | CI → Build Signed AAB & IPA → **Chờ duyệt Dual Approval (`production`)** → Đẩy Google Play (Draft) & TestFlight |

---

## 3. Thiết lập 1 lần duy nhất (Admin)

### Bước 1: Deploy OTA Server (Render / Docker)
Cấu hình các biến môi trường cho service trong `render.yaml`:
- `NODE_ENV=production`
- `BASE_URL=https://<domain-ota-cua-ban>`
- `OTA_API_KEY=<chuỗi-bí-mật-ngẫu-nhiên>` *(bắt buộc để bảo vệ API upload/xóa)*
- `AWS_S3_BUCKET`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` *(khuyến nghị để lưu file build và đồng bộ `ota/db.json` không mất dữ liệu khi restart)*

### Bước 2: Bật quyền gọi Reusable Workflow trên GitHub
Trên repo **`mobile-cicd-admin`**:
- Vào **Settings → Actions → General → Access**
- Chọn **Accessible from repositories in the organization** *(hoặc để repo **Public** nếu dùng tài khoản cá nhân)*.

### Bước 3: Khai báo Secrets (Organization hoặc từng Repo App)
Vào **Settings → Secrets and variables → Actions** và khai báo các nhóm cần dùng:

| Nhóm | Secrets |
| :--- | :--- |
| **OTA Portal** | `OTA_SERVER_URL`, `OTA_API_KEY` |
| **Thông báo** | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_THREAD_ID` *(hoặc `SLACK_WEBHOOK_URL`, `TEAMS_WEBHOOK_URL`)* |
| **AWS S3** | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_S3_BUCKET`, `AWS_REGION` |
| **Android Store** | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `GPLAY_SERVICE_ACCOUNT_JSON` |
| **iOS Store** | `APPLE_CERTIFICATE_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, `PROVISIONING_PROFILE_BASE64`, `APP_STORE_CONNECT_API_KEY_KEY`, `APP_STORE_CONNECT_API_KEY_KEY_ID`, `APP_STORE_CONNECT_API_KEY_ISSUER_ID` |

---

## 4. Phân quyền người dùng & Quy tắc (RBAC & Rulesets)

Mô hình này phân quyền **theo Team**, không cấp lẻ từng user trên từng repo. Khi chạy `./setup-github-rules.sh`, script tự tạo sẵn **3 Teams**, **3 Environments** và **2 Rulesets**, nhưng bạn **vẫn cần thêm từng user vào đúng Team** (script chỉ tạo Team rỗng).

### Bước 1: Thêm user vào đúng Team (Organization → Teams)

| Team | Quyền trên Repo App | Được làm gì |
| :--- | :--- | :--- |
| **`mobile-developers`** | `Write` (`push`) | Code trên nhánh feature/`dev`, mở PR vào `main`. **Không** được push thẳng `main`, **không** được tạo tag `v*`, **không** được duyệt deploy `production`. |
| **`mobile-tech-leads`** | `Maintain` | Mọi quyền của Dev + review/approve PR vào `main` + duyệt (approve) deploy `production`. |
| **`release-managers`** | `Maintain` | Duyệt deploy `production` + **được phép tạo tag `v*.*.*`** (bypass Tag Ruleset) để kích hoạt phát hành Store. |

> Thêm nhanh user vào Team bằng CLI (hoặc thao tác trên GitHub Web → **Org → Teams → Add a member**):
> ```bash
> gh api -X PUT orgs/phong-mobile/teams/mobile-developers/memberships/<github-username> -f role=member
> gh api -X PUT orgs/phong-mobile/teams/mobile-tech-leads/memberships/<github-username> -f role=member
> gh api -X PUT orgs/phong-mobile/teams/release-managers/memberships/<github-username> -f role=member
> ```
> *(Nếu dùng **Personal Account** thay vì Organization: không có Team, bạn mời từng user tại **Repo → Settings → Collaborators**).*

### Bước 2: Quy tắc đã tự áp dụng khi chạy `./setup-github-rules.sh`
- **Nhánh `main`:** Cấm push trực tiếp / force-push / xóa nhánh; bắt buộc mở PR, ít nhất 1 approve, bắt buộc Code Owner review, giải quyết hết comment và pass 2 CI checks (`🧪 CI — Lint, TypeCheck & Unit Tests` & `🛡️ Admin Governance & Security Check`).
- **Tag `v*.*.*`:** Chỉ team `release-managers` (hoặc Repo Admin ở Personal mode) được tạo/xóa tag.
- **Environment `production`:** Bật **Dual Approval** (`mobile-tech-leads` / `release-managers` duyệt, cấm tự duyệt chính mình `prevent_self_approval: true`, chờ 5 phút) trước khi chạy job đẩy Google Play / TestFlight.
- **Khuyến nghị thêm `.github/CODEOWNERS` trong repo app** (vì Ruleset có bật `require_code_owner_review`):
  ```text
  * @phong-mobile/mobile-tech-leads
  ```
- **Lưu ý gói GitHub:** Private repo trên gói **GitHub Free** không hỗ trợ Environment Protection Rules (Dual Approval) và một số Branch Ruleset nâng cao (cần gói **GitHub Team / Enterprise** hoặc repo Public).

---

## 5. Tích hợp vào một dự án App mới

1. **Bật quyền Workflow trên Repo App:**
   - **Settings → Actions → General → Workflow permissions** → chọn **Read and write permissions**.
2. **Thiết lập Rulesets & Dual Approval:**
   ```bash
   gh auth login
   ./setup-github-rules.sh
   ```
3. **Tạo file `.github/workflows/ci.yml` trong Repo App:**
   ```yaml
   name: "Mobile CI/CD"

   on:
     push:
       branches: [main, dev]
       tags: ['v*.*.*']
     pull_request:
       branches: [main, dev]
     workflow_dispatch:
       inputs:
         environment:
           description: "Môi trường (để trống để tự nhận diện)"
           required: false
           default: ""

   jobs:
     pipeline:
       uses: phong-mobile/mobile-cicd-admin/.github/workflows/master-pipeline.yml@main
       with:
         app_name: "MyMobileApp"
         bundle_id: "com.company.mymobileapp"
         environment: ${{ inputs.environment || '' }}
         build_ios: false      # Tag v*.*.* tự động build iOS
         strict_checks: true   # Fail CI nếu lint / tsc / test lỗi
       secrets: inherit
   ```
4. **(Tuỳ chọn) Copy bộ công cụ chạy local:**
   Copy `configs/Makefile`, `configs/android/fastlane/Fastfile`, `configs/ios/fastlane/Fastfile`, `ota-distribution/scripts/upload-build.sh` vào dự án app.

---

## 6. Các lệnh thường dùng

```bash
# Chạy OTA Server cục bộ
npm start

# Upload build trực tiếp từ máy local lên OTA Portal
OTA_API_KEY="<your-key>" ./ota-distribution/scripts/upload-build.sh \
  --file path/to/app-release.apk \
  --env dev \
  --name "MyMobileApp" \
  -m "Bản test mới cho QA"

# Tạo tag chuẩn SemVer để kích hoạt Production Release (Google Play / TestFlight)
make release-tag v=1.0.0 m="Phát hành phiên bản 1.0.0"
```

---

## 7. Ghi chú nếu áp dụng cho GitLab

- Toàn bộ **OTA Server**, **Fastlane**, **Makefile**, `upload-build.sh`, `notify-telegram.sh` dùng lại được trực tiếp trên GitLab.
- Riêng phần pipeline cần tạo template `.gitlab-ci.yml` (gọi bằng `include: project`) và khai báo lại bảng Secrets ở mục 3 trong **Settings → CI/CD → Variables** (bật **Masked** và **Protected** cho biến production).

> Xem hướng dẫn chi tiết từng bước tại [docs/ONBOARDING_GUIDE.md](docs/ONBOARDING_GUIDE.md).
