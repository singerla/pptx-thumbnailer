#!/usr/bin/env node
/**
 * Tiny HTTP microservice around convertPptxToImages(). No framework, no
 * multipart: the request body IS the pptx file.
 *
 *   POST /thumbnails?width=400            body: raw .pptx bytes
 *     -> 200 application/json  { slideCount, format, slides: [{index, file, data(base64)}] }
 *     -> Accept: application/zip (or ?as=zip)   a zip of slide-<n>.png
 *     -> ?slide=3&as=image                       a single binary image
 *   GET /healthz
 *
 * Env: PORT, HOST, THUMBNAILER_CONCURRENCY, MAX_UPLOAD_MB, SOFFICE_BIN,
 *      PDFTOCAIRO_BIN, TIMEOUT_MS, MAX_WIDTH, MAX_DPI, THUMBNAILER_TOKEN
 */
import * as http from 'http';
import { createHash, timingSafeEqual } from 'crypto';
import { execFile } from 'child_process';
import { ZipFile } from 'yazl';
import {
  ConversionError,
  ConvertOptions,
  convertPptxToImages,
  MAX_DPI,
  MAX_WIDTH,
  SlideImage,
} from './convert';
import { Semaphore } from './queue';

export interface ServerOptions {
  port?: number;
  host?: string;
  /** Parallel LibreOffice conversions (default env THUMBNAILER_CONCURRENCY or 1). */
  concurrency?: number;
  /** Reject uploads above this size (default env MAX_UPLOAD_MB or 100). */
  maxUploadMb?: number;
  /**
   * Shared secret (default env THUMBNAILER_TOKEN). When set, every
   * conversion request needs `Authorization: Bearer <token>`; /healthz stays
   * open. Unset, the service is unauthenticated, as before.
   */
  token?: string;
  /**
   * How many conversions may wait for a slot (default env MAX_QUEUE or 16).
   * Each waiting request holds its upload in memory, so an unbounded queue
   * is an unbounded heap; beyond the limit the answer is 503 + Retry-After.
   */
  maxQueue?: number;
}

/** Constant-time comparison; hashing first makes the lengths equal. */
function sameSecret(a: string, b: string): boolean {
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function binaryAvailable(bin: string, versionFlag: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(bin, [versionFlag], (err) => resolve(!err));
  });
}

function zipSlides(slides: SlideImage[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new ZipFile();
    for (const slide of slides) {
      zip.addBuffer(slide.data, slide.file);
    }
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
    zip.end();
  });
}

function readBody(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        // Stop reading, but leave the socket open: destroying it here cut
        // the connection before the 413 could be written, so the client saw
        // a reset instead of the reason. The 413 reply closes it.
        req.pause();
        req.removeAllListeners('data');
        chunks.length = 0;
        reject(new HttpError(413, `Upload exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function intParam(
  params: URLSearchParams,
  name: string,
  max?: number
): number | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  const value = parseInt(raw, 10);
  if (isNaN(value) || value < 0) {
    throw new HttpError(400, `Invalid ${name} '${raw}'`);
  }
  if (max !== undefined && value > max) {
    throw new HttpError(400, `${name} '${raw}' exceeds the maximum of ${max}`);
  }
  return value;
}

/** A positive integer from the environment, else the fallback. */
function envLimit(name: string, fallback: number): number {
  const value = parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function createServer(opts: ServerOptions = {}): http.Server {
  const concurrency =
    opts.concurrency ??
    parseInt(process.env.THUMBNAILER_CONCURRENCY ?? '1', 10);
  const maxUploadBytes =
    (opts.maxUploadMb ?? parseInt(process.env.MAX_UPLOAD_MB ?? '100', 10)) *
    1024 *
    1024;
  const timeoutMs = process.env.TIMEOUT_MS
    ? parseInt(process.env.TIMEOUT_MS, 10)
    : undefined;
  // The service is unauthenticated; an unbounded width or dpi is a memory
  // bomb for whoever can reach it.
  const maxWidth = envLimit('MAX_WIDTH', MAX_WIDTH);
  const maxDpi = envLimit('MAX_DPI', MAX_DPI);
  const token = opts.token ?? process.env.THUMBNAILER_TOKEN ?? '';
  const maxQueue = opts.maxQueue ?? envLimit('MAX_QUEUE', 16);
  // Requests admitted and not yet answered: running, waiting or uploading.
  let admitted = 0;
  const semaphore = new Semaphore(concurrency);

  return http.createServer(async (req, res) => {
    const sendJson = (status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      const headers: http.OutgoingHttpHeaders = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      };
      if (status === 503) headers['Retry-After'] = 5;
      if (status === 413) {
        // The rest of the upload is not read; the connection cannot be
        // reused. Give the reply a moment to leave before closing.
        headers.Connection = 'close';
        res.on('finish', () => setTimeout(() => req.destroy(), 250).unref());
      }
      res.writeHead(status, headers);
      res.end(body);
    };

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/healthz') {
        const [soffice, pdftocairo] = await Promise.all([
          binaryAvailable(process.env.SOFFICE_BIN ?? 'soffice', '--version'),
          // pdftocairo has no --version; -v prints the version and exits 0
          binaryAvailable(process.env.PDFTOCAIRO_BIN ?? 'pdftocairo', '-v'),
        ]);
        const ok = soffice && pdftocairo;
        sendJson(ok ? 200 : 503, {
          status: ok ? 'ok' : 'unavailable',
          soffice,
          pdftocairo,
        });
        return;
      }

      if (
        req.method === 'POST' &&
        (url.pathname === '/thumbnails' || url.pathname === '/convert')
      ) {
        if (token) {
          // Before the body is read: an unauthorized caller must not be able
          // to make the service buffer an upload.
          const header = req.headers.authorization ?? '';
          const given = /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? '';
          if (!given || !sameSecret(given, token)) {
            throw new HttpError(401, 'Missing or invalid bearer token');
          }
        }

        const params = url.searchParams;
        const format =
          (params.get('format') as ConvertOptions['format']) ?? 'png';
        if (format !== 'png' && format !== 'jpeg') {
          throw new HttpError(400, `Invalid format '${format}'`);
        }
        const convertOpts: ConvertOptions = {
          width: intParam(params, 'width', maxWidth),
          dpi: intParam(params, 'dpi', maxDpi),
          slide: intParam(params, 'slide'),
          format,
          timeoutMs,
        };

        // Refuse by the declared size before a byte is buffered.
        const declared = parseInt(req.headers['content-length'] ?? '', 10);
        if (declared > maxUploadBytes) {
          throw new HttpError(413, `Upload exceeds ${maxUploadBytes} bytes`);
        }
        if (admitted >= concurrency + maxQueue) {
          throw new HttpError(
            503,
            `Busy: ${admitted} conversions running or waiting - retry later`
          );
        }

        let slides: SlideImage[];
        admitted++;
        try {
          const body = await readBody(req, maxUploadBytes);
          if (body.length === 0) {
            throw new HttpError(
              400,
              'Empty body — POST the raw .pptx file as request body'
            );
          }
          slides = await semaphore.use(() =>
            convertPptxToImages(body, convertOpts)
          );
        } finally {
          admitted--;
        }

        const accept = req.headers.accept ?? '';
        const as =
          params.get('as') ??
          (accept.includes('application/zip') ? 'zip' : 'json');

        if (as === 'zip') {
          const zip = await zipSlides(slides);
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="slides.zip"',
            'Content-Length': zip.length,
          });
          res.end(zip);
        } else if (as === 'image' || as === 'png') {
          if (slides.length !== 1) {
            throw new HttpError(
              400,
              'as=image requires selecting a single slide (?slide=<n>)'
            );
          }
          res.writeHead(200, {
            'Content-Type': format === 'jpeg' ? 'image/jpeg' : 'image/png',
            'Content-Length': slides[0].data.length,
          });
          res.end(slides[0].data);
        } else {
          sendJson(200, {
            slideCount: slides.length,
            format,
            slides: slides.map((s) => ({
              index: s.index,
              file: s.file,
              data: s.data.toString('base64'),
            })),
          });
        }
        return;
      }

      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(err.status, { error: err.message });
      } else if (err instanceof ConversionError) {
        sendJson(422, { error: err.message });
      } else {
        console.error('Unexpected error:', err);
        sendJson(500, { error: 'Internal server error' });
      }
    }
  });
}

export function startServer(opts: ServerOptions = {}): http.Server {
  const port = opts.port ?? parseInt(process.env.PORT ?? '3000', 10);
  const host = opts.host ?? process.env.HOST ?? '0.0.0.0';
  const server = createServer(opts);
  server.listen(port, host, () => {
    console.log(`pptx-thumbnailer listening on http://${host}:${port}`);
  });
  installShutdown(server);
  return server;
}

/**
 * Stop on SIGTERM/SIGINT. As PID 1 of a container node has no default
 * handler for either, so `docker stop` waited out its grace period and
 * killed the process, mid-conversion or idle alike. Now the listener closes,
 * a running conversion may finish (SHUTDOWN_GRACE_MS, default 8000 - below
 * docker's 10 s), and the process exits. A second signal exits at once.
 */
function installShutdown(server: http.Server): void {
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    const grace = envLimit('SHUTDOWN_GRACE_MS', 8000);
    console.log(`${signal}: closing, waiting up to ${grace} ms for running conversions`);
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => {
      console.error('Shutdown grace period over, exiting');
      process.exit(1);
    }, grace).unref();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

/* istanbul ignore next -- direct execution (node dist/server.js) */
if (require.main === module) {
  startServer();
}
