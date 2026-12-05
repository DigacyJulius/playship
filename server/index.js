import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { imageSize } from 'image-size';
import { inspectBuildFile } from './parsers/buildInspector.js';
import { generateSampleBuild } from './services/sampleGenerator.js';
import {
  validateServiceAccountJson,
  verifyPlayConnection,
  executePublishPipeline,
} from './services/playApi.js';
import { generateCicdArtifacts } from './services/cicdExporter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const BUILDS_DIR = path.join(DATA_DIR, 'builds');
const ASSETS_DIR = path.join(DATA_DIR, 'assets');
const RELEASES_FILE = path.join(DATA_DIR, 'releases.json');

await fs.mkdir(BUILDS_DIR, { recursive: true });
await fs.mkdir(ASSETS_DIR, { recursive: true });

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(PUBLIC_DIR));
app.use('/uploaded-assets', express.static(ASSETS_DIR));

// In-memory state (builds catalog, active credentials, graphic assets, publish jobs)
const builds = new Map();
const assets = new Map();
const jobs = new Map();
let activeCredentials = null; // Never returned raw to clients

async function readReleaseHistory() {
  try {
    const raw = await fs.readFile(RELEASES_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function appendReleaseHistory(entry) {
  const list = await readReleaseHistory();
  list.unshift(entry);
  await fs.writeFile(RELEASES_FILE, JSON.stringify(list.slice(0, 50), null, 2));
}

// Multer storage for builds (.apk / .aab)
const buildUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, BUILDS_DIR),
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}-${safe}`);
    },
  }),
  limits: { fileSize: 500 * 1024 * 1024 }, // 500 MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext !== '.apk' && ext !== '.aab') {
      return cb(new Error('Only .apk and .aab Android build files are accepted.'));
    }
    cb(null, true);
  },
});

// Multer storage for Play Store graphics (icon, featureGraphic, phoneScreenshots)
const assetUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, ASSETS_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.png';
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!/^image\/(png|jpeg|jpg|webp)$/.test(file.mimetype)) {
      return cb(new Error('Only PNG, JPEG, or WebP images are supported.'));
    }
    cb(null, true);
  },
});

// ---- Health ----
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'PlayShip',
    version: '1.0.0',
    hasCredentials: Boolean(activeCredentials),
  });
});

// ---- Build Upload & Inspection ----
app.post('/api/builds/upload', buildUpload.single('build'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No .apk or .aab file uploaded.' });
    }
    const inspected = await inspectBuildFile(req.file.path, req.file.originalname);
    const id = crypto.randomBytes(6).toString('hex');
    const record = { id, uploadedAt: new Date().toISOString(), ...inspected };
    builds.set(id, record);
    res.json({ build: sanitizeBuild(record) });
  } catch (err) {
    if (req.file?.path) {
      await fs.unlink(req.file.path).catch(() => {});
    }
    res.status(400).json({ error: err.message || 'Failed to inspect Android build.' });
  }
});

app.post('/api/builds/sample', async (req, res) => {
  try {
    const type = req.body?.type === 'aab' ? 'aab' : 'apk';
    const { filePath, originalName } = await generateSampleBuild({
      type,
      outputDir: BUILDS_DIR,
      dataDir: DATA_DIR,
    });
    const inspected = await inspectBuildFile(filePath, originalName);
    const id = crypto.randomBytes(6).toString('hex');
    const record = { id, isSample: true, uploadedAt: new Date().toISOString(), ...inspected };
    builds.set(id, record);
    res.json({ build: sanitizeBuild(record) });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to generate sample build.' });
  }
});

app.get('/api/builds', (_req, res) => {
  const list = Array.from(builds.values())
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
    .map(sanitizeBuild);
  res.json({ builds: list });
});

function sanitizeBuild(b) {
  const { storedPath, ...rest } = b;
  return rest;
}

// ---- Google Play Credentials ----
app.get('/api/credentials/status', (_req, res) => {
  if (!activeCredentials) {
    return res.json({ connected: false });
  }
  res.json({
    connected: true,
    clientEmail: activeCredentials.client_email,
    projectId: activeCredentials.project_id,
    privateKeyId: activeCredentials.private_key_id
      ? `${activeCredentials.private_key_id.slice(0, 8)}...`
      : 'configured',
  });
});

app.post('/api/credentials', (req, res) => {
  try {
    const raw = req.body?.json ?? req.body;
    const parsed = validateServiceAccountJson(raw);
    activeCredentials = parsed;
    res.json({
      connected: true,
      clientEmail: parsed.client_email,
      projectId: parsed.project_id,
      privateKeyId: parsed.private_key_id ? `${parsed.private_key_id.slice(0, 8)}...` : 'configured',
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/credentials', (_req, res) => {
  activeCredentials = null;
  res.json({ connected: false });
});

app.post('/api/play/verify', async (req, res) => {
  try {
    if (!activeCredentials) {
      return res.status(400).json({
        ok: false,
        code: 'NO_CREDENTIALS',
        message: 'Upload a Google Cloud Service Account JSON key first.',
      });
    }
    const packageName = String(req.body?.packageName || '').trim();
    if (!packageName) {
      return res.status(400).json({
        ok: false,
        code: 'NO_PACKAGE',
        message: 'Enter a package name (or upload an APK/AAB first) to verify Play Console access.',
      });
    }
    const result = await verifyPlayConnection(activeCredentials, packageName);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// ---- Store Listing Graphic Assets ----
const ASSET_RULES = {
  icon: {
    label: 'App Icon',
    validate: (w, h) =>
      w === 512 && h === 512
        ? { ok: true, note: 'Exact 512 × 512 px (Play Store standard)' }
        : { ok: false, note: `Got ${w} × ${h} px — Google Play requires exactly 512 × 512 px PNG.` },
  },
  featureGraphic: {
    label: 'Feature Graphic',
    validate: (w, h) =>
      w === 1024 && h === 500
        ? { ok: true, note: 'Exact 1024 × 500 px (Play Store standard)' }
        : { ok: false, note: `Got ${w} × ${h} px — Google Play requires exactly 1024 × 500 px.` },
  },
  phoneScreenshots: {
    label: 'Phone Screenshot',
    validate: (w, h) => {
      const minSide = Math.min(w, h);
      const maxSide = Math.max(w, h);
      const ratioOk = maxSide <= minSide * 2;
      const sizeOk = minSide >= 320 && maxSide <= 3840;
      return sizeOk && ratioOk
        ? { ok: true, note: `${w} × ${h} px (Valid Play Store screenshot)` }
        : {
            ok: false,
            note: `Got ${w} × ${h} px — min side 320 px, max side 3840 px, aspect ratio <= 2:1.`,
          };
    },
  },
};

app.post('/api/assets/upload', assetUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No image file provided.' });
    }
    const imageType = req.body?.imageType;
    const rule = ASSET_RULES[imageType];
    if (!rule) {
      await fs.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ error: 'Invalid imageType. Use icon, featureGraphic, or phoneScreenshots.' });
    }

    const buf = await fs.readFile(req.file.path);
    const dims = imageSize(buf);
    const width = dims.width || 0;
    const height = dims.height || 0;
    const validation = rule.validate(width, height);

    const id = crypto.randomBytes(6).toString('hex');
    const assetRecord = {
      id,
      imageType,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      storedPath: req.file.path,
      url: `/uploaded-assets/${path.basename(req.file.path)}`,
      sizeBytes: req.file.size,
      width,
      height,
      validation,
    };
    assets.set(id, assetRecord);

    const { storedPath, ...publicAsset } = assetRecord;
    res.json({ asset: publicAsset });
  } catch (err) {
    if (req.file?.path) {
      await fs.unlink(req.file.path).catch(() => {});
    }
    res.status(400).json({ error: err.message || 'Failed to process image asset.' });
  }
});

// ---- Publish Pipeline Execution + SSE Stream ----
app.post('/api/publish', (req, res) => {
  const {
    buildId,
    packageName,
    track = 'internal',
    status = 'completed',
    rolloutFraction = 1,
    releaseName = '',
    inAppUpdatePriority = 0,
    releaseNotes = [],
    listing = null,
    assetIds = [],
    dryRun = false,
    simulate = false,
  } = req.body || {};

  const build = builds.get(buildId);
  if (!build) {
    return res.status(400).json({ error: 'Selected build not found. Upload an APK or AAB in Stage 1.' });
  }

  const resolvedPackage = (packageName || build.manifest.packageName || '').trim();
  if (!resolvedPackage) {
    return res.status(400).json({ error: 'Package name is required.' });
  }

  const useSimulation = Boolean(simulate || !activeCredentials);
  const graphics = (assetIds || []).map((id) => assets.get(id)).filter(Boolean);

  const jobId = crypto.randomBytes(6).toString('hex');
  const job = {
    id: jobId,
    createdAt: new Date().toISOString(),
    events: [],
    clients: new Set(),
    done: false,
    result: null,
  };
  jobs.set(jobId, job);

  const emit = (event) => {
    job.events.push(event);
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of job.clients) {
      client.write(payload);
    }
  };

  // Run asynchronously so client can connect to SSE immediately
  setImmediate(async () => {
    const result = await executePublishPipeline(
      {
        credentials: activeCredentials,
        build,
        packageName: resolvedPackage,
        track,
        status,
        rolloutFraction: Number(rolloutFraction),
        releaseName,
        inAppUpdatePriority: Number(inAppUpdatePriority),
        releaseNotes,
        listing,
        graphics,
        dryRun: Boolean(dryRun),
        simulate: useSimulation,
      },
      emit
    );

    job.done = true;
    job.result = result;

    await appendReleaseHistory({
      id: jobId,
      timestamp: new Date().toISOString(),
      packageName: resolvedPackage,
      fileName: build.originalName,
      buildType: build.buildType,
      versionCode: result.versionCode || build.manifest.versionCode,
      versionName: result.versionName || build.manifest.versionName,
      track,
      status,
      mode: useSimulation ? 'simulation' : dryRun ? 'dry-run' : 'live',
      ok: result.ok,
      error: result.error?.message || null,
    });

    emit({ type: 'complete', result });
    for (const client of job.clients) {
      client.end();
    }
    job.clients.clear();
  });

  res.json({ jobId, mode: useSimulation ? 'simulation' : dryRun ? 'dry-run' : 'live' });
});

app.get('/api/publish/:jobId/stream', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Publish job not found.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  // Replay buffered events so nothing is missed
  for (const ev of job.events) {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  }

  if (job.done) {
    return res.end();
  }

  job.clients.add(res);
  req.on('close', () => {
    job.clients.delete(res);
  });
});

// ---- Release History ----
app.get('/api/releases', async (_req, res) => {
  const releases = await readReleaseHistory();
  res.json({ releases });
});

// ---- CI/CD Export ----
app.post('/api/export/cicd', (req, res) => {
  const artifacts = generateCicdArtifacts(req.body || {});
  res.json(artifacts);
});

// ---- Source Code Bundle Download ----
app.get('/api/export/source.zip', async (_req, res) => {
  try {
    const zip = new AdmZip();
    const includeTopLevel = ['package.json', 'package-lock.json', 'README.md', '.gitignore'];
    for (const file of includeTopLevel) {
      const fullPath = path.join(ROOT_DIR, file);
      try {
        await fs.access(fullPath);
        zip.addLocalFile(fullPath, 'playship');
      } catch {
        // skip optional missing file
      }
    }
    zip.addLocalFolder(PUBLIC_DIR, 'playship/public');
    zip.addLocalFolder(path.join(ROOT_DIR, 'server'), 'playship/server');

    const buffer = zip.toBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="playship-source.zip"');
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to package source archive.' });
  }
});

// Global error handler (including Multer errors)
app.use((err, _req, res, _next) => {
  res.status(400).json({ error: err.message || 'Request failed.' });
});

const PORT = Number(process.env.PORT) || 3456;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`PlayShip server listening on http://localhost:${PORT}`);
});
