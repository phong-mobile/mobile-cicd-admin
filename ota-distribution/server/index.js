const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const QRCode = require('qrcode');
const plist = require('plist');
const cors = require('cors');
const dotenv = require('dotenv');
const { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');

// Load environment variables
dotenv.config();

const PORT = process.env.PORT || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const OTA_API_KEY = (process.env.OTA_API_KEY || '').trim();
const ALLOW_UNAUTHENTICATED = process.env.OTA_ALLOW_UNAUTHENTICATED === 'true';
const REQUIRE_AUTH_FOR_READ = process.env.OTA_REQUIRE_AUTH_FOR_READ === 'true';

let BASE_URL = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
if (BASE_URL.includes('ota-distribution-v1.onrender.com')) {
  BASE_URL = process.env.RENDER_EXTERNAL_URL || 'https://mobile-cicd-admin.onrender.com';
}
BASE_URL = BASE_URL.replace(/\/+$/, '');

const BUCKET_NAME = (process.env.AWS_S3_BUCKET || '').trim();
const AWS_REGION = (process.env.AWS_REGION || 'ap-southeast-2').trim();
const IS_S3_CONFIGURED = Boolean(
  process.env.AWS_ACCESS_KEY_ID &&
  process.env.AWS_SECRET_ACCESS_KEY &&
  BUCKET_NAME
);
const S3_DB_KEY = process.env.OTA_S3_DB_KEY || 'ota/db.json';

const s3Client = IS_S3_CONFIGURED
  ? new S3Client({
      region: AWS_REGION,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    })
  : null;

const app = express();
app.disable('x-powered-by');

// Paths
const DB_PATH = process.env.OTA_DB_PATH || path.join(__dirname, 'db.json');
const UPLOADS_PATH = process.env.OTA_UPLOADS_PATH || path.join(__dirname, 'uploads');

if (!fs.existsSync(UPLOADS_PATH)) {
  fs.mkdirSync(UPLOADS_PATH, { recursive: true });
}

// ============================================================================
// 🔐 AUTHENTICATION HELPERS (Timing-Safe API Key)
// ============================================================================
function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function extractApiKey(req) {
  const headerKey = req.get('x-api-key');
  if (headerKey) return headerKey.trim();

  const authHeader = req.get('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function isValidApiKey(req) {
  if (!OTA_API_KEY) {
    return !IS_PRODUCTION || ALLOW_UNAUTHENTICATED;
  }
  const provided = extractApiKey(req);
  if (!provided) return false;
  return crypto.timingSafeEqual(sha256Buffer(provided), sha256Buffer(OTA_API_KEY));
}

function requireApiKey(req, res, next) {
  if (!OTA_API_KEY && IS_PRODUCTION && !ALLOW_UNAUTHENTICATED) {
    return res.status(503).json({
      error: 'Server chưa cấu hình OTA_API_KEY trong môi trường production. Vui lòng thiết lập biến môi trường OTA_API_KEY.'
    });
  }
  if (!isValidApiKey(req)) {
    return res.status(401).json({
      error: 'Unauthorized: Thiếu hoặc sai OTA API Key (header x-api-key hoặc Authorization: Bearer <key>).'
    });
  }
  return next();
}

// ============================================================================
// 💾 PERSISTENT DB WITH ATOMIC WRITES, MUTEX QUEUE & S3 SYNC
// ============================================================================
let dbCache = null;
let dbWriteChain = Promise.resolve();

function loadLocalDB() {
  try {
    if (fs.existsSync(DB_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
      if (parsed && typeof parsed === 'object' && parsed.apps && typeof parsed.apps === 'object') {
        return parsed;
      }
    }
  } catch (e) {
    console.warn('⚠️ Failed to parse local db.json, initializing empty DB:', e.message);
  }
  return { apps: {} };
}

function writeLocalDBAtomic(data) {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${DB_PATH}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, DB_PATH);
}

async function syncDBFromS3() {
  if (!IS_S3_CONFIGURED || !s3Client) {
    dbCache = loadLocalDB();
    return dbCache;
  }
  try {
    const resp = await s3Client.send(
      new GetObjectCommand({ Bucket: BUCKET_NAME, Key: S3_DB_KEY })
    );
    const bodyString = await resp.Body.transformToString('utf-8');
    const parsed = JSON.parse(bodyString);
    if (parsed && typeof parsed === 'object' && parsed.apps && typeof parsed.apps === 'object') {
      dbCache = parsed;
      writeLocalDBAtomic(dbCache);
      console.log(`☁️ Loaded ${Object.keys(dbCache.apps).length} build(s) from S3 (${S3_DB_KEY})`);
      return dbCache;
    }
  } catch (e) {
    if (e.name !== 'NoSuchKey' && e.$metadata?.httpStatusCode !== 404) {
      console.warn('⚠️ Could not load db.json from S3, falling back to local:', e.message);
    }
  }
  dbCache = loadLocalDB();
  return dbCache;
}

function getDB() {
  if (!dbCache) {
    dbCache = loadLocalDB();
  }
  return dbCache;
}

function mutateDB(mutator) {
  const run = async () => {
    const db = getDB();
    const result = await mutator(db);
    writeLocalDBAtomic(db);

    if (IS_S3_CONFIGURED && s3Client) {
      await s3Client.send(
        new PutObjectCommand({
          Bucket: BUCKET_NAME,
          Key: S3_DB_KEY,
          Body: JSON.stringify(db, null, 2),
          ContentType: 'application/json',
          CacheControl: 'no-cache, no-store, must-revalidate',
        })
      );
    }
    return result;
  };

  dbWriteChain = dbWriteChain.then(run, run);
  return dbWriteChain;
}

// ============================================================================
// ☁️ S3 UPLOAD HELPER
// ============================================================================
function sanitizeFileName(rawName) {
  const base = path.basename(String(rawName || 'build.bin'));
  return base.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function isValidBuildId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}

async function uploadToS3(file) {
  const safeName = sanitizeFileName(file.originalname);
  const fileKey = `ota/${Date.now()}-${nanoid(6)}-${safeName}`;
  const fileStream = fs.createReadStream(file.path);

  let contentType = 'application/octet-stream';
  const ext = path.extname(safeName).toLowerCase();
  if (ext === '.apk') contentType = 'application/vnd.android.package-archive';
  else if (ext === '.ipa') contentType = 'application/octet-stream';
  else if (ext === '.aab') contentType = 'application/octet-stream';
  else if (ext === '.zip') contentType = 'application/zip';

  const upload = new Upload({
    client: s3Client,
    params: {
      Bucket: BUCKET_NAME,
      Key: fileKey,
      Body: fileStream,
      ContentType: contentType,
    },
  });

  await upload.done();
  try {
    fs.unlinkSync(file.path);
  } catch (e) {
    console.warn('⚠️ Warning deleting temp file:', e.message);
  }

  return `https://${BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${fileKey}`;
}

// ============================================================================
// MIDDLEWARE
// ============================================================================
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use('/uploads', express.static(UPLOADS_PATH));
app.use(express.static(path.join(__dirname, '../web/public')));

// Multer Configuration - Hỗ trợ .ipa, .apk, .aab, .zip
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_PATH),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${nanoid()}${ext}`);
  },
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowedExts = ['.ipa', '.apk', '.aab', '.zip'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowedExts.includes(ext)) {
      const err = new Error(`Chỉ chấp nhận các file cài đặt mobile (${allowedExts.join(', ')}). Nhận được: ${ext || '(không có phần mở rộng)'}`);
      err.statusCode = 400;
      return cb(err);
    }
    cb(null, true);
  },
  limits: { fileSize: 1024 * 1024 * 1024 }, // 1GB limit
});

function normalizeEnvironment(rawEnv) {
  if (!rawEnv) return 'dev';
  const val = String(rawEnv).trim().toLowerCase();
  if (val.startsWith('pro')) return 'prod';
  if (val === 'beta' || val === 'staging') return 'beta';
  if (val === 'dev' || val === 'development' || val === 'debug') return 'dev';
  return val.slice(0, 32);
}

function normalizeFlavor(rawFlavor, env) {
  if (rawFlavor) {
    const val = String(rawFlavor).trim().toLowerCase();
    if (val.startsWith('pro')) return 'pro';
    if (val === 'beta' || val === 'staging') return 'beta';
    if (val === 'dev' || val === 'development') return 'dev';
    return val.slice(0, 32);
  }
  if (env === 'prod') return 'pro';
  if (env === 'beta') return 'beta';
  return 'dev';
}

// ============================================================================
// ROUTES
// ============================================================================
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    s3Enabled: IS_S3_CONFIGURED,
    authEnabled: Boolean(OTA_API_KEY),
    authEnforced: Boolean(OTA_API_KEY || (IS_PRODUCTION && !ALLOW_UNAUTHENTICATED)),
  });
});

app.get('/api/ota/auth-status', (req, res) => {
  res.json({
    authRequired: Boolean(OTA_API_KEY || (IS_PRODUCTION && !ALLOW_UNAUTHENTICATED)),
    readAuthRequired: REQUIRE_AUTH_FOR_READ,
    authenticated: isValidApiKey(req),
  });
});

/**
 * Upload API (Protected by OTA_API_KEY)
 * POST /api/ota/upload
 */
app.post('/api/ota/upload', requireApiKey, upload.any(), async (req, res) => {
  const file = req.files && req.files.length > 0 ? req.files[0] : null;
  try {
    if (!file) {
      return res.status(400).json({ error: 'Vui lòng chọn file build (.ipa, .apk, .aab) để upload' });
    }

    const ext = path.extname(file.originalname).toLowerCase();
    const isIos = ext === '.ipa';
    const rawPlatform = String(req.body.platform || (isIos ? 'ios' : 'android')).trim().toLowerCase();
    const platform = rawPlatform === 'ios' ? 'ios' : 'android';
    const fileType = ext.replace('.', '');

    const rawEnv = req.body.environment || req.body.env || req.body.BUILD_ENV || 'dev';
    const environment = normalizeEnvironment(rawEnv);
    const flavor = normalizeFlavor(req.body.flavor, environment);

    const appName = String(req.body.appName || req.body.app_name || (isIos ? 'iOS App' : 'Android App')).trim().slice(0, 120);
    const version = String(req.body.version || '1.0.0').trim().slice(0, 64);
    const buildNumber = String(req.body.buildNumber || req.body.build_number || req.body.BUILD_NUMBER || '1').trim().slice(0, 32);
    const bundleId = String(req.body.bundleId || req.body.bundle_id || req.body.package_name || 'com.app').trim().slice(0, 150);

    const message = String(req.body.message || req.body.m || req.body.MESSAGE || 'Bản build nội bộ mới').trim().slice(0, 500);
    const author = String(req.body.author || req.body.AUTHOR || '').trim().slice(0, 80);
    const branch = String(req.body.branch || req.body.refName || req.body.REF_NAME || 'main').trim().slice(0, 120);

    const id = nanoid(10);
    let fileUrl;

    if (IS_S3_CONFIGURED) {
      fileUrl = await uploadToS3(file);
    } else {
      fileUrl = `${BASE_URL}/uploads/${file.filename}`;
    }

    let plistUrl = '';
    let installUrl = fileUrl;

    if (isIos) {
      plistUrl = `${BASE_URL}/api/ota/plist/${id}.plist`;
      installUrl = `itms-services://?action=download-manifest&url=${encodeURIComponent(plistUrl)}`;
    }

    const webInstallUrl = `${BASE_URL}/ota/${id}`;
    const qrTargetUrl = isIos ? installUrl : webInstallUrl;
    const qrCode = await QRCode.toDataURL(qrTargetUrl);

    const sizeBytes = file.size || 0;
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2) + ' MB';

    const appData = {
      id,
      appName,
      version,
      buildNumber,
      bundleId,
      platform,
      fileType,
      environment,
      flavor,
      message,
      author,
      branch,
      fileUrl,
      plistUrl,
      installUrl,
      webInstallUrl,
      qrCode,
      sizeBytes,
      sizeMb,
      createdAt: new Date().toISOString(),
    };

    await mutateDB((db) => {
      db.apps[id] = appData;
    });

    console.log(`✅ [OTA UPLOAD] ${appName} v${version} (${environment.toUpperCase()} / ${platform.toUpperCase()}) - ${message}`);

    res.json({
      success: true,
      data: appData,
    });
  } catch (err) {
    if (file && file.path && fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch (_) {}
    }
    console.error('❌ [OTA UPLOAD ERROR]:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

/**
 * Generate manifest.plist cho iOS
 * GET /api/ota/plist/:id.plist
 */
app.get('/api/ota/plist/:id.plist', (req, res) => {
  const { id } = req.params;
  if (!isValidBuildId(id)) {
    return res.status(400).send('Invalid build ID');
  }
  const db = getDB();
  const appData = db.apps[id];

  if (!appData) {
    return res.status(404).send('Không tìm thấy ứng dụng');
  }

  const manifest = {
    items: [
      {
        assets: [
          {
            kind: 'software-package',
            url: appData.fileUrl || appData.ipaUrl,
          },
        ],
        metadata: {
          'bundle-identifier': appData.bundleId,
          'bundle-version': appData.version,
          kind: 'software',
          title: appData.appName,
        },
      },
    ],
  };

  const xml = plist.build(manifest);
  res.set('Content-Type', 'application/xml');
  res.send(xml);
});

/**
 * Get All Apps List
 * GET /api/ota/list?env=dev&platform=ios
 */
app.get('/api/ota/list', (req, res, next) => {
  if (REQUIRE_AUTH_FOR_READ) {
    return requireApiKey(req, res, next);
  }
  return next();
}, (req, res) => {
  const db = getDB();
  let apps = Object.values(db.apps || {}).sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
  );

  const { env, platform, flavor } = req.query;
  if (env && env !== 'all') {
    const norm = normalizeEnvironment(env);
    apps = apps.filter((a) => a.environment === norm);
  }
  if (platform && platform !== 'all') {
    apps = apps.filter((a) => a.platform === String(platform).toLowerCase());
  }
  if (flavor && flavor !== 'all') {
    apps = apps.filter((a) => a.flavor === String(flavor).toLowerCase());
  }

  res.json(apps);
});

/**
 * Get App Details
 * GET /api/ota/details/:id
 */
app.get('/api/ota/details/:id', (req, res) => {
  const { id } = req.params;
  if (!isValidBuildId(id)) {
    return res.status(400).json({ error: 'ID bản build không hợp lệ' });
  }
  const db = getDB();
  const appData = db.apps[id];

  if (!appData) {
    return res.status(404).json({ error: 'Không tìm thấy bản build' });
  }

  res.json(appData);
});

/**
 * Delete App (Protected by OTA_API_KEY)
 * DELETE /api/ota/delete/:id
 */
app.delete('/api/ota/delete/:id', requireApiKey, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidBuildId(id)) {
      return res.status(400).json({ error: 'ID bản build không hợp lệ' });
    }
    const db = getDB();
    const appData = db.apps[id];

    if (!appData) {
      return res.status(404).json({ error: 'Không tìm thấy bản build' });
    }

    const targetUrl = appData.fileUrl || appData.ipaUrl || '';

    if (targetUrl.includes('amazonaws.com') && IS_S3_CONFIGURED && s3Client) {
      const urlParts = targetUrl.split('.com/');
      const key = urlParts[1];
      if (key) {
        const command = new DeleteObjectCommand({
          Bucket: BUCKET_NAME,
          Key: decodeURIComponent(key),
        });
        await s3Client.send(command).catch((e) => console.warn('S3 delete warn:', e.message));
      }
    } else if (targetUrl.includes('/uploads/')) {
      const fileName = path.basename(targetUrl);
      const filePath = path.join(UPLOADS_PATH, fileName);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }

    await mutateDB((currentDb) => {
      delete currentDb.apps[id];
    });

    console.log(`🗑️ [OTA DELETE] Đã xóa build: ${id} (${appData.appName})`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/public/index.html'));
});

app.get('/ota/:id', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/public/install.html'));
});

// Express error handler (Multer & validation errors)
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: `Lỗi upload file: ${err.message}` });
  }
  if (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }
  return next();
});

async function startServer() {
  await syncDBFromS3();

  console.log('==========================================================================');
  console.log('🚀 MOBILE OTA & MULTI-ENVIRONMENT DISTRIBUTION SERVER');
  console.log('==========================================================================');
  console.log('PORT:          ', PORT);
  console.log('BASE_URL:      ', BASE_URL);
  console.log('AUTH Enabled:  ', Boolean(OTA_API_KEY));
  if (!OTA_API_KEY) {
    console.warn(
      IS_PRODUCTION && !ALLOW_UNAUTHENTICATED
        ? '🔒 WARNING: OTA_API_KEY chưa được cấu hình! Các API upload/delete sẽ bị chặn (503) trong môi trường production.'
        : '⚠️ WARNING: OTA_API_KEY chưa được cấu hình (đang chạy chế độ development không xác thực).'
    );
  }
  console.log('S3 Configured: ', {
    enabled: IS_S3_CONFIGURED,
    bucket: BUCKET_NAME || '(not set)',
    region: AWS_REGION,
    dbSyncKey: IS_S3_CONFIGURED ? S3_DB_KEY : '(local db.json only)',
  });
  console.log('==========================================================================');

  return app.listen(PORT, () => {
    console.log(`✨ Server OTA đang hoạt động tại: ${BASE_URL}`);
    console.log(`👉 Truy cập Dashboard: ${BASE_URL}`);
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('❌ Failed to start OTA server:', err);
    process.exit(1);
  });
}

module.exports = { app, startServer, syncDBFromS3 };
