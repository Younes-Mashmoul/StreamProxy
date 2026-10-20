const express = require('express');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const app = express();
const CONFIG_FILE = './config.json';
const STREAMS_FILE = './streams.json';

// ─── Config ───────────────────────────────────────────────────────────────────

const defaultConfig = {
  outputPath: './output',
  hls_time: 4,
  hls_list_size: 5,
  hls_init_time: 2,
  baseUrl: 'http://localhost',
  port: 3000
};

function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      return { ...defaultConfig, ...data };
    } catch {
      return { ...defaultConfig };
    }
  }
  return { ...defaultConfig };
}

function generateId() {
  let id;
  do {
    id = Math.random().toString(36).slice(2, 7);
  } while (streams.has(id));
  return id;
}

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

function saveStreams() {
  const streamsData = [];
  for (const [id, stream] of streams.entries()) {
    streamsData.push({
      id: stream.id,
      url: stream.url,
      name: stream.name,
      createdAt: stream.createdAt,
    });
  }
  fs.writeFileSync(STREAMS_FILE, JSON.stringify(streamsData, null, 2));
}

function loadStreams() {
  if (!fs.existsSync(STREAMS_FILE)) return;
  
  try {
    const data = JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8'));
    console.log(`Loading ${data.length} saved stream(s)...`);
    
    data.forEach((streamData, index) => {
      const stream = {
        id: streamData.id,
        url: streamData.url,
        name: streamData.name,
        status: 'starting',
        process: null,
        restartCount: 0,
        restartTimer: null,
        stableTimer: null,
        watchdogTimer: null,
        lastSegmentAt: null,
        generation: 0,
        error: null,
        createdAt: new Date(streamData.createdAt),
        startedAt: null,
        logs: [],
      };
      
      streams.set(stream.id, stream);
      
      // شروع خودکار استریم با تاخیر متفاوت برای هر کدام
      const delay = 1000 + (index * 2000); // 1s, 3s, 5s, 7s, ...
      setTimeout(() => {
        console.log(`Auto-starting stream: ${stream.name} (${stream.id})`);
        startFFmpeg(stream);
      }, delay);
    });
  } catch (err) {
    console.error('Failed to load streams:', err.message);
  }
}

let config = loadConfig();

// ─── State ────────────────────────────────────────────────────────────────────

const streams = new Map(); // id -> streamObj

/*
  streamObj = {
    id, url, name,
    status: 'starting' | 'running' | 'error' | 'stopped' | 'restarting',
    process: ChildProcess | null,
    restartCount: number,
    restartTimer: Timeout | null,
    error: string | null,
    createdAt: Date,
    startedAt: Date | null,
    logs: string[],         // circular buffer of last MAX_LOG_LINES lines
  }
*/

const MAX_RESTARTS     = Infinity;
const RESTART_DELAY_BASE = 5000;   // ۵ ثانیه (اولین retry)
const RESTART_DELAY_MAX  = 60000;  // حداکثر ۶۰ ثانیه
const STABLE_THRESHOLD   = 30000;  // اگر ۳۰ ثانیه زنده موند، restartCount ریست میشه
const WATCHDOG_INTERVAL  = 20000;  // هر ۲۰ ثانیه چک کن ffmpeg هنوز داره segment تولید می‌کنه
const MAX_LOG_LINES = 80;

// ─── Logging ──────────────────────────────────────────────────────────────────

function pushLog(stream, line) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  stream.logs.push(`[${ts}] ${line}`);
  if (stream.logs.length > MAX_LOG_LINES) {
    stream.logs.shift();
  }
}

// ─── FFmpeg ───────────────────────────────────────────────────────────────────

function getStreamDir(id) {
  return path.join(config.outputPath, id);
}

function startFFmpeg(stream) {
  const dir = getStreamDir(stream.id);
  fs.mkdirSync(dir, { recursive: true });

  const playlistPath = path.join(dir, 'index.m3u8');

  // generation guard: هر بار startFFmpeg صدا زده می‌شه یه نسل جدید می‌سازه تا
  // event handler های پروسه‌ی قبلی (که ممکنه دیر بعد از استارت پروسه‌ی جدید fire بشن)
  // نتونن روی state پروسه‌ی جدید اثر بذارن (جلوگیری از race condition دو FFmpeg همزمان)
  stream.generation = (stream.generation || 0) + 1;
  const myGen = stream.generation;

  const args = [
    '-loglevel', 'warning',
    '-re',
    '-fflags', '+genpts+discardcorrupt',
    '-err_detect', 'ignore_err',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_at_eof', '1',
    '-reconnect_delay_max', '2',
    '-i', stream.url,
    '-c', 'copy',
    '-vsync', 'passthrough',
    '-avoid_negative_ts', 'make_zero',
    '-f', 'hls',
    '-hls_time', String(config.hls_time),
    '-hls_list_size', String(config.hls_list_size),
    '-hls_init_time', String(config.hls_init_time),
    '-hls_flags', 'delete_segments+append_list+temp_file',
    playlistPath
  ];

  pushLog(stream, `▶ Starting FFmpeg: ffmpeg ${args.join(' ')}`);

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

  stream.process = proc;
  stream.status = 'starting';
  stream.error = null;
  stream.startedAt = new Date();

  // اگر timerهای قبلی هنوز فعاله، کنسل کن
  if (stream.stableTimer) {
    clearTimeout(stream.stableTimer);
    stream.stableTimer = null;
  }
  if (stream.watchdogTimer) {
    clearInterval(stream.watchdogTimer);
    stream.watchdogTimer = null;
  }
  stream.lastSegmentAt = null;

  let stderrBuf = '';
  const PROGRESS_RE = /^(frame|fps|bitrate|total_size|out_time|dup_frames|drop_frames|speed|progress)[\s=]/i;

  // ── تشخیص طغیان discontinuity ──────────────────────────────────────────
  // اگر منبع بالادستی پشت سر هم PTS جهش بزند، ffmpeg سالم می‌ماند اما پخش
  // خراب می‌شود (همان چیزی که با استاپ/استارت دستی حل می‌شد).
  // اینجا این حالت را خودکار تشخیص داده و پروسه را ری‌استارت می‌کنیم.
  const DISCONTINUITY_WINDOW_MS = 10000; // پنجره‌ی زمانی بررسی
  const DISCONTINUITY_THRESHOLD = 12;    // بیشتر از این تعداد در پنجره = خراب
  let discontinuityTimestamps = [];
  let discontinuityRestartTriggered = false;

  proc.stderr.on('data', (data) => {
    if (myGen !== stream.generation) return; // پروسه‌ی نسل قدیمی، دیگه معتبر نیست
    stderrBuf += data.toString();
    const lines = stderrBuf.split('\n');
    stderrBuf = lines.pop(); // keep incomplete last line

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      // خطوط پیشرفت مداوم ffmpeg را نادیده بگیر
      if (PROGRESS_RE.test(trimmed)) continue;
      // خطوط که فقط آمار هستند (مثل "size= 1234kB time=...")
      if (/^\s*size=\s*\d/.test(trimmed)) continue;
      // خطوط Opening '...' for reading/writing را فیلتر کن
      if (/Opening\s+'[^']*'\s+for\s+(reading|writing)/i.test(trimmed)) continue;
      // خطوط با آدرس memory که عملیات روتین گزارش می‌دهند
      // ولی خطاهای مهم (error، 404، failed، discontinuity) رو نگه دار
      const isRoutineMemAddr = /\[(hls|https?|tcp|udp|file)\s*@\s*0x[0-9a-f]+\]/i.test(trimmed);
      const isImportantError = /error|failed|404|discontinuity|keepalive|playlist/i.test(trimmed);
      if (isRoutineMemAddr && !isImportantError) continue;

      pushLog(stream, line);
      // وقتی ffmpeg شروع به نوشتن فایل‌ها کرد => واقعاً running هست
      if (line.includes('muxer') || line.includes('Output #') || line.includes('hls')) {
        stream.status = 'running';
        stream.lastSegmentAt = Date.now(); // watchdog reset
      }

      // شمارش discontinuity در پنجره زمانی اخیر
      if (/timestamp discontinuity/i.test(trimmed) && !discontinuityRestartTriggered) {
        const now = Date.now();
        discontinuityTimestamps.push(now);
        discontinuityTimestamps = discontinuityTimestamps.filter(t => now - t <= DISCONTINUITY_WINDOW_MS);

        if (discontinuityTimestamps.length > DISCONTINUITY_THRESHOLD) {
          discontinuityRestartTriggered = true;
          pushLog(stream, `⚠ Too many timestamp discontinuities (${discontinuityTimestamps.length} in ${DISCONTINUITY_WINDOW_MS / 1000}s) — force restarting stream`);
          stream.error = 'Source timestamp drift detected — auto-restarting';
          if (stream.process) {
            stream.process.kill('SIGTERM');
          }
        }
      }
    }
  });

  // stdout is usually empty but capture anyway
  proc.stdout.on('data', (data) => {
    if (myGen !== stream.generation) return;
    const lines = data.toString().split('\n');
    for (const line of lines) {
      if (line.trim()) pushLog(stream, `[stdout] ${line}`);
    }
  });

  proc.on('spawn', () => {
    if (myGen !== stream.generation) return;
    // فقط log بزن - status رو هنوز 'running' نکن چون ممکنه اتصال برقرار نشه
    pushLog(stream, '✓ Process spawned, connecting to source...');
    stream.lastSegmentAt = Date.now();

    // بعد از STABLE_THRESHOLD ثانیه اگر هنوز زنده بود => موفق، restartCount رو reset کن
    stream.stableTimer = setTimeout(() => {
      stream.stableTimer = null;
      if (myGen !== stream.generation) return;
      if (stream.status === 'running' && stream.process) {
        if (stream.restartCount > 0) {
          pushLog(stream, `✓ Stream stable for ${STABLE_THRESHOLD/1000}s — reset retry counter (was ${stream.restartCount})`);
          stream.restartCount = 0;
        }
      }
    }, STABLE_THRESHOLD);

    // Watchdog: هر WATCHDOG_INTERVAL چک کن آیا ffmpeg هنوز segment تولید می‌کنه
    // با چک کردن mtime آخرین فایل .ts روی دیسک (نه فقط stderr)
    stream.watchdogTimer = setInterval(() => {
      if (myGen !== stream.generation || !stream.process || stream.status === 'stopped') {
        clearInterval(stream.watchdogTimer);
        stream.watchdogTimer = null;
        return;
      }
      if (stream.status !== 'running') return; // هنوز داره start می‌شه

      // آخرین mtime فایل .ts رو از دیسک بخون
      try {
        const dir = getStreamDir(stream.id);
        if (fs.existsSync(dir)) {
          const files = fs.readdirSync(dir).filter(f => f.endsWith('.ts'));
          if (files.length > 0) {
            const mtimes = files.map(f => fs.statSync(path.join(dir, f)).mtimeMs);
            const latestMtime = Math.max(...mtimes);
            if (latestMtime > (stream.lastSegmentAt || 0)) {
              stream.lastSegmentAt = latestMtime; // فعال است، reset کن
              return;
            }
          }
        }
      } catch { /* ignore fs errors */ }

      const idleMs = Date.now() - (stream.lastSegmentAt || stream.startedAt?.getTime() || Date.now());
      const maxIdle = WATCHDOG_INTERVAL * 3; // ۶۰ ثانیه بدون segment
      if (idleMs > maxIdle) {
        pushLog(stream, `⚠ Watchdog: no new segments for ${Math.round(idleMs/1000)}s — killing hung process`);
        stream.error = `Stream hung — no output for ${Math.round(idleMs/1000)}s`;
        clearInterval(stream.watchdogTimer);
        stream.watchdogTimer = null;
        if (stream.process) {
          stream.process.kill('SIGKILL');
        }
        // close event خودش scheduleRestart رو صدا می‌زنه
      }
    }, WATCHDOG_INTERVAL);
  });

  proc.on('error', (err) => {
    if (myGen !== stream.generation) return; // پروسه‌ی قدیمی، دیگه برای stream فعلی معتبر نیست
    stream.status = 'error';
    stream.error = err.message;
    stream.process = null;
    if (stream.stableTimer) {
      clearTimeout(stream.stableTimer);
      stream.stableTimer = null;
    }
    if (stream.watchdogTimer) {
      clearInterval(stream.watchdogTimer);
      stream.watchdogTimer = null;
    }
    pushLog(stream, `✗ Process error: ${err.message}`);
    scheduleRestart(stream);
  });

  proc.on('close', (code) => {
    if (myGen !== stream.generation) {
      // این پروسه متعلق به یه نسل قدیمیه (مثلاً با دکمه‌ی start/restart جایگزین شده)
      // نباید هیچ تغییری روی state فعلی stream بذاره یا scheduleRestart صدا بزنه،
      // وگرنه یه پروسه‌ی FFmpeg اضافه/زامبی اسپاون می‌شه (race condition)
      return;
    }

    // Flush remaining stderr buffer
    if (stderrBuf.trim()) pushLog(stream, stderrBuf);
    stderrBuf = '';

    stream.process = null;

    // timerها دیگه معنا ندارن
    if (stream.stableTimer) {
      clearTimeout(stream.stableTimer);
      stream.stableTimer = null;
    }
    if (stream.watchdogTimer) {
      clearInterval(stream.watchdogTimer);
      stream.watchdogTimer = null;
    }

    if (stream.status === 'stopped') {
      pushLog(stream, `■ Process stopped intentionally (code ${code})`);
      return;
    }

    if (discontinuityRestartTriggered) {
      // این حالت یعنی خود منبع دچار drift شده، نه یک خرابی واقعی ffmpeg.
      // بدون backoff و بدون افزایش restartCount، فوراً دوباره وصل می‌شویم
      // (دقیقاً معادل استاپ/استارت دستی که مشکل را حل می‌کرد).
      stream.status = 'restarting';
      pushLog(stream, '↻ Reconnecting immediately after timestamp drift...');
      setTimeout(() => startFFmpeg(stream), 500);
      return;
    }

    if (code !== 0) {
      stream.status = 'error';
      stream.error = `FFmpeg exited with code ${code}`;
      pushLog(stream, `✗ ${stream.error}`);
      scheduleRestart(stream);
    } else {
      // FFmpeg گاهی با کد 0 خارج می‌شه حتی وقتی منبع قطع شده (مثل 404 playlist)
      // پس اینجا هم restart می‌کنیم مگر اینکه user خودش stop کرده باشه
      stream.status = 'error';
      stream.error = 'FFmpeg unexpectedly exited (code 0) — source may have dropped';
      pushLog(stream, `⚠ ${stream.error}`);
      scheduleRestart(stream);
    }
  });
}

function scheduleRestart(stream) {
  // اگر قبلاً یه restart در راه بود، کنسل کن (double-schedule جلوگیری)
  if (stream.restartTimer) {
    clearTimeout(stream.restartTimer);
    stream.restartTimer = null;
  }

  stream.status = 'restarting';
  stream.restartCount += 1;

  // Exponential backoff: 5s, 10s, 20s, 40s, max 60s
  const delay = Math.min(RESTART_DELAY_BASE * Math.pow(2, stream.restartCount - 1), RESTART_DELAY_MAX);
  pushLog(stream, `↻ Retry #${stream.restartCount} in ${delay / 1000}s...`);

  stream.restartTimer = setTimeout(() => {
    stream.restartTimer = null;
    // اگر در این فاصله user خودش stop کرده بود، restart نزن
    if (stream.status === 'stopped') {
      pushLog(stream, '■ Restart cancelled — stream was stopped by user');
      return;
    }
    startFFmpeg(stream);
  }, delay);
}

function stopStream(stream) {
  if (stream.restartTimer) {
    clearTimeout(stream.restartTimer);
    stream.restartTimer = null;
  }
  if (stream.stableTimer) {
    clearTimeout(stream.stableTimer);
    stream.stableTimer = null;
  }
  if (stream.watchdogTimer) {
    clearInterval(stream.watchdogTimer);
    stream.watchdogTimer = null;
  }
  stream.status = 'stopped';
  if (stream.process) {
    stream.process.kill('SIGTERM');
    stream.process = null;
  }
  pushLog(stream, '■ Stream stopped by user');
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

const localIP = getLocalIP();

function isValidUrl(str) {
  try {
    const u = new URL(str);
    return ['http:', 'https:', 'rtmp:', 'rtsp:', 'udp:', 'rtp:'].includes(u.protocol);
  } catch {
    return false;
  }
}

function streamToJSON(stream) {
  const baseUrl = config.baseUrl.replace(/\/$/, '');
  return {
    id: stream.id,
    name: stream.name,
    url: stream.url,
    status: stream.status,
    error: stream.error,
    restartCount: stream.restartCount,
    createdAt: stream.createdAt,
    startedAt: stream.startedAt,
    localUrl: `http://${localIP}:${config.port}/streams/${stream.id}/index.m3u8`,
    nginxUrl: `${baseUrl}/streams/${stream.id}/index.m3u8`,
    logCount: stream.logs.length,
  };
}

// ─── Middleware ───────────────────────────────────────────────────────────────

app.use(express.json());
app.use(express.static('public'));

// express.static یه‌بار مسیر رو bind می‌کنه؛ چون outputPath از پنل تنظیمات در حین اجرا
// قابل تغییره، اینجا handler رو هر بار که outputPath عوض شد دوباره می‌سازیم تا لینک‌های
// جدید /streams/... همیشه از مسیر فعلی serve بشن (نه مسیر زمان بوت سرور)
let streamsStaticPath = null;
let streamsStaticHandler = null;
function getStreamsStaticHandler() {
  const resolved = path.resolve(config.outputPath);
  if (resolved !== streamsStaticPath) {
    streamsStaticPath = resolved;
    streamsStaticHandler = express.static(resolved);
  }
  return streamsStaticHandler;
}
app.use('/streams', (req, res, next) => getStreamsStaticHandler()(req, res, next));

// ─── Auth ─────────────────────────────────────────────────────────────────────
// توکن فقط از متغیر محیطی یا با ادیت دستی config.json (کلید authToken) قابل تنظیمه —
// عمداً به لیست کلیدهای قابل تغییر POST /api/config اضافه نشده، چون اگه از طریق API
// (که خودش قبل از ست شدن توکن محافظت نمی‌شه) قابل تنظیم بود، هر کاربر ناشناس روی شبکه
// می‌تونست زودتر از ادمین یه توکن دلخواه ست کنه و دسترسی رو قفل/تصاحب کنه.
const AUTH_TOKEN = process.env.STREAM_PROXY_TOKEN || config.authToken || '';
if (!AUTH_TOKEN) {
  console.warn('⚠ هشدار: STREAM_PROXY_TOKEN تنظیم نشده — تمام API بدون احراز هویت در دسترسه. برای محافظت، متغیر محیطی STREAM_PROXY_TOKEN را ست کنید.');
}

function requireAuth(req, res, next) {
  if (!AUTH_TOKEN) return next(); // سازگاری با نصب‌های قدیمی: بدون توکن یعنی auth غیرفعال
  const header = req.headers['authorization'] || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : null;
  const token = bearer || req.headers['x-api-token'];
  if (token !== AUTH_TOKEN) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

app.use('/api', requireAuth);

// ─── API: Streams ─────────────────────────────────────────────────────────────

app.get('/api/streams', (req, res) => {
  res.json([...streams.values()].map(streamToJSON));
});

app.post('/api/streams', (req, res) => {
  const { url, name } = req.body;
  if (!url) return res.status(400).json({ error: 'url is required' });
  if (!isValidUrl(url)) return res.status(400).json({ error: 'Invalid or unsupported URL scheme. Use http, https, rtmp, rtsp, udp, or rtp.' });

  const id = generateId();
  const stream = {
    id,
    url,
    name: name?.trim() || url,
    status: 'starting',
    process: null,
    restartCount: 0,
    restartTimer: null,
    stableTimer: null,
    watchdogTimer: null,
    lastSegmentAt: null,
    generation: 0,
    error: null,
    createdAt: new Date(),
    startedAt: null,
    logs: [],
  };

  streams.set(id, stream);
  startFFmpeg(stream);
  saveStreams(); // ذخیره در فایل

  res.status(201).json(streamToJSON(stream));
});

app.get('/api/streams/:id', (req, res) => {
  const stream = streams.get(req.params.id);
  if (!stream) return res.status(404).json({ error: 'Not found' });
  res.json(streamToJSON(stream));
});

// Get logs for a stream — supports ?since=N to get only new lines
app.get('/api/streams/:id/logs', (req, res) => {
  const stream = streams.get(req.params.id);
  if (!stream) return res.status(404).json({ error: 'Not found' });

  const since = parseInt(req.query.since ?? '0', 10);
  const lines = stream.logs.slice(since);
  res.json({ total: stream.logs.length, lines });
});

app.post('/api/streams/:id/stop', (req, res) => {
  const stream = streams.get(req.params.id);
  if (!stream) return res.status(404).json({ error: 'Not found' });
  stopStream(stream);
  res.json(streamToJSON(stream));
});

app.post('/api/streams/:id/start', (req, res) => {
  const stream = streams.get(req.params.id);
  if (!stream) return res.status(404).json({ error: 'Not found' });
  if (stream.status !== 'stopped') stopStream(stream);
  stream.restartCount = 0; // reset counter on manual start
  startFFmpeg(stream);
  res.json(streamToJSON(stream));
});

app.delete('/api/streams/:id', (req, res) => {
  const stream = streams.get(req.params.id);
  if (!stream) return res.status(404).json({ error: 'Not found' });
  stopStream(stream);

  const dir = getStreamDir(stream.id);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  streams.delete(stream.id);
  saveStreams(); // ذخیره تغییرات در فایل
  res.json({ success: true });
});

// ─── API: Server Info ───────────────────────────────────────────────────────

app.get('/api/server-info', (req, res) => {
  res.json({
    ip: localIP,
    port: config.port,
    baseUrl: config.baseUrl,
    outputPath: path.resolve(config.outputPath),
    nginxFound: checkNginxInstalled() ? true : false,
    nginxConfig: fs.existsSync(NGINX_CONF) ? path.resolve(NGINX_CONF) : null
  });
});

// ─── API: Nginx ──────────────────────────────────────────────────────────────

const NGINX_CONF = './nginx.conf';

function checkNginxInstalled() {
  try {
    execSync('where nginx', { stdio: 'pipe', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function findNginxPath() {
  try {
    const out = execSync('where nginx', { encoding: 'utf8', windowsHide: true });
    return out.trim().split(/\r?\n/)[0].trim();
  } catch {
    return null;
  }
}

app.get('/api/nginx-status', (req, res) => {
  const installed = checkNginxInstalled();
  const nginxPath = installed ? findNginxPath() : null;
  const configPath = path.resolve(NGINX_CONF);
  const configExists = fs.existsSync(NGINX_CONF);

  res.json({
    installed,
    path: nginxPath,
    configPath,
    configExists
  });
});

app.post('/api/setup-nginx', (req, res) => {
  try {
    if (!checkNginxInstalled()) {
      return res.status(400).json({ error: 'nginx not found in PATH. Please install nginx first.' });
    }

    const nginxPath = findNginxPath();
    const nginxDir = nginxPath ? path.dirname(nginxPath).replace(/\\/g, '/') : 'C:/nginx';
    const outputAbsolute = path.resolve(config.outputPath).replace(/\\/g, '/');
    const configContent = generateNginxConfig(outputAbsolute, config.port, nginxDir);

    // Ensure logs/ directory exists for nginx error_log and pid
    fs.mkdirSync(path.resolve('./logs'), { recursive: true });

    fs.writeFileSync(NGINX_CONF, configContent, 'utf8');
    const configAbsolute = path.resolve(NGINX_CONF);

    // Also copy mime.types from nginx install dir if needed
    const mimeSrc = path.join(nginxDir, 'conf', 'mime.types');
    const mimeDst = path.join(path.resolve('.'), 'mime.types');
    if (fs.existsSync(mimeSrc) && !fs.existsSync(mimeDst)) {
      fs.copyFileSync(mimeSrc, mimeDst);
    }

    // Test config
    try {
      execSync(`"${nginxPath}" -t -c "${configAbsolute}"`, { stdio: 'pipe', windowsHide: true });
    } catch (err) {
      const details = err.stderr ? err.stderr.toString() : err.message;
      console.error('nginx -t failed:', details);
      return res.status(500).json({
        error: 'nginx config test failed',
        details
      });
    }

    // Try to start/reload nginx
    let started = false;
    try {
      execSync(`"${nginxPath}" -c "${configAbsolute}"`, { stdio: 'pipe', windowsHide: true, timeout: 5000 });
      started = true;
    } catch {
      // Maybe nginx is already running with different config, try reload
      try {
        execSync(`"${nginxPath}" -s reload -c "${configAbsolute}"`, { stdio: 'pipe', windowsHide: true, timeout: 5000 });
        started = true;
      } catch {
        try {
          execSync(`"${nginxPath}" -c "${configAbsolute}"`, { stdio: 'pipe', windowsHide: true, timeout: 5000 });
          started = true;
        } catch {
          started = false;
        }
      }
    }

    res.json({
      success: true,
      configPath: configAbsolute,
      nginxPath,
      started,
      message: started
        ? `nginx config written to ${configAbsolute} and nginx started`
        : `config written to ${configAbsolute}. Start nginx manually.`
    });
  } catch (err) {
    console.error('setup-nginx error:', err);
    res.status(500).json({ error: err.message });
  }
});

function generateNginxConfig(outputDir, port, nginxDir) {
  const projectDir = path.resolve('.').replace(/\\/g, '/');
  return `worker_processes  1;
error_log  ${projectDir}/logs/error.log warn;
pid        ${projectDir}/logs/nginx.pid;

events {
    worker_connections  1024;
}

http {
    include       ${nginxDir}/conf/mime.types;
    default_type  application/octet-stream;

    sendfile        on;
    keepalive_timeout  65;

    # HLS stream types
    types {
        application/vnd.apple.mpegurl    m3u8;
        video/mp2t                       ts;
    }

    server {
        listen       80;
        server_name  _;

        # CORS headers
        add_header Access-Control-Allow-Origin "*" always;
        add_header Access-Control-Allow-Methods "GET, OPTIONS" always;
        add_header Access-Control-Allow-Headers "Range" always;

        # HLS segments - serve directly from disk (no cache)
        location /streams/ {
            alias ${outputDir}/;
            add_header Cache-Control "no-cache, no-store, must-revalidate" always;
            add_header Expires -1 always;
            add_header Access-Control-Allow-Origin "*" always;

            # Disable access log for performance
            access_log off;

            # CORS preflight
            if ($request_method = OPTIONS) {
                add_header Access-Control-Allow-Origin "*" always;
                add_header Access-Control-Allow-Methods "GET, OPTIONS" always;
                add_header Access-Control-Allow-Headers "Range" always;
                return 204;
            }
        }

        # Dashboard & API - proxy to Node.js
        location / {
            proxy_pass http://127.0.0.1:${port};
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection 'upgrade';
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_cache_bypass $http_upgrade;

            add_header Access-Control-Allow-Origin "*" always;

            if ($request_method = OPTIONS) {
                add_header Access-Control-Allow-Origin "*" always;
                add_header Access-Control-Allow-Methods "GET, POST, DELETE, OPTIONS" always;
                add_header Access-Control-Allow-Headers "Content-Type, Range" always;
                return 204;
            }
        }

        error_page   500 502 503 504  /50x.html;
        location = /50x.html {
            root   html;
        }
    }
}
`;
}

// ─── API: Config ──────────────────────────────────────────────────────────────

app.get('/api/config', (req, res) => {
  res.json({ config });
});

// دایرکتوری‌های حساس ویندوز که هرگز نباید به‌عنوان outputPath پذیرفته بشن
function isSafeOutputPath(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  const resolved = path.resolve(p);
  if (resolved === path.parse(resolved).root) return false; // ریشه‌ی درایو، مثل C:\
  const lower = resolved.toLowerCase();
  const blocked = [
    (process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows').toLowerCase(),
    'c:\\program files',
    'c:\\program files (x86)',
  ];
  return !blocked.some(b => lower === b || lower.startsWith(b + path.sep));
}

function isValidBaseUrl(str) {
  try {
    const u = new URL(str.replace(/\/$/, ''));
    return ['http:', 'https:'].includes(u.protocol);
  } catch {
    return false;
  }
}

app.post('/api/config', (req, res) => {
  const allowed = ['outputPath', 'hls_time', 'hls_list_size', 'hls_init_time', 'baseUrl', 'port'];

  if (req.body.outputPath !== undefined && !isSafeOutputPath(req.body.outputPath)) {
    return res.status(400).json({ error: 'مسیر خروجی نامعتبر یا خطرناک است' });
  }
  if (req.body.baseUrl !== undefined && req.body.baseUrl !== '' && !isValidBaseUrl(req.body.baseUrl)) {
    return res.status(400).json({ error: 'baseUrl باید یک آدرس معتبر http یا https باشد' });
  }
  if (req.body.port !== undefined && (!Number.isInteger(req.body.port) || req.body.port < 1 || req.body.port > 65535)) {
    return res.status(400).json({ error: 'port باید عددی بین 1 تا 65535 باشد' });
  }

  const oldPort = config.port;
  for (const key of allowed) {
    if (req.body[key] !== undefined) config[key] = req.body[key];
  }
  if (config.baseUrl) config.baseUrl = config.baseUrl.replace(/\/$/, '');
  saveConfig();

  if (config.port !== oldPort) {
    rebindPort(config.port, oldPort);
  }

  res.json({ success: true, config });
});

// ─── Graceful Shutdown ────────────────────────────────────────────────────────

function shutdown() {
  console.log('\nShutting down...');
  for (const stream of streams.values()) stopStream(stream);
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ─── Start ────────────────────────────────────────────────────────────────────

fs.mkdirSync(path.resolve(config.outputPath), { recursive: true });

let server = app.listen(config.port, () => {
  console.log(`HLS Proxy running on http://${localIP}:${config.port}`);

  // بارگذاری استریم‌های ذخیره شده
  loadStreams();
});

// اگه از پنل تنظیمات پورت عوض بشه، سرور رو روی پورت جدید rebind می‌کنیم تا لینک‌هایی
// که streamToJSON می‌سازه (که همیشه config.port فعلی رو نشون می‌دن) واقعاً درست باشن
function rebindPort(newPort, oldPort) {
  const oldServer = server;
  oldServer.close();
  const newServer = app.listen(newPort, () => {
    server = newServer;
    console.log(`HLS Proxy rebound to http://${localIP}:${newPort}`);
  });
  newServer.on('error', (err) => {
    console.error(`Failed to bind port ${newPort}, reverting to ${oldPort}:`, err.message);
    config.port = oldPort;
    saveConfig();
    server = app.listen(oldPort, () => {
      console.log(`HLS Proxy reverted to http://${localIP}:${oldPort}`);
    });
  });
}
