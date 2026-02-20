/**
 * Recording proxy server - intercepts LLM API calls and records sessions
 */

import express, { Request, Response, NextFunction } from 'express';
import { createProxyMiddleware, RequestHandler } from 'http-proxy-middleware';
import { Session, Turn, Message } from './types.js';
import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';

interface RecorderOptions {
  port?: number;
  target?: string;
  outputDir?: string;
  sessionName?: string;
  autoSave?: boolean;
  onTurn?: (turn: Turn) => void;
}

interface PendingRequest {
  startTime: number;
  body: unknown;
}

export class Recorder {
  private app: express.Express;
  private server: ReturnType<express.Express['listen']> | null = null;
  private options: Required<RecorderOptions>;
  private currentSession: Session;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private requestCounter = 0;

  constructor(options: RecorderOptions = {}) {
    this.options = {
      port: options.port ?? 8080,
      target: options.target ?? 'https://api.openai.com',
      outputDir: options.outputDir ?? './recordings',
      sessionName: options.sessionName ?? `session-${Date.now()}`,
      autoSave: options.autoSave ?? true,
      onTurn: options.onTurn ?? (() => {}),
    };

    this.currentSession = this.createSession();
    this.app = express();
    this.setupMiddleware();
  }

  private createSession(): Session {
    return {
      id: `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: this.options.sessionName,
      recorded_at: new Date().toISOString(),
      provider: this.detectProvider(this.options.target),
      base_url: this.options.target,
      turns: [],
    };
  }

  private detectProvider(target: string): Session['provider'] {
    if (target.includes('openai.com')) return 'openai';
    if (target.includes('anthropic.com')) return 'anthropic';
    return 'generic';
  }

  private setupMiddleware(): void {
    // Parse JSON bodies
    this.app.use(express.json({ limit: '50mb' }));

    // Intercept chat completions
    this.app.use('/v1/chat/completions', this.interceptChatCompletions.bind(this));
    this.app.use('/chat/completions', this.interceptChatCompletions.bind(this));

    // Proxy all other requests
    const proxy = createProxyMiddleware({
      target: this.options.target,
      changeOrigin: true,
      selfHandleResponse: false,
    });
    this.app.use('/', proxy as RequestHandler);
  }

  private async interceptChatCompletions(req: Request, res: Response, next: NextFunction): Promise<void> {
    const requestId = `req-${++this.requestCounter}`;
    const startTime = Date.now();

    this.pendingRequests.set(requestId, {
      startTime,
      body: req.body,
    });

    // Forward request to target
    const targetUrl = `${this.options.target}/v1/chat/completions`;
    
    try {
      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': req.headers.authorization as string,
        },
        body: JSON.stringify(req.body),
      });

      const responseBody = await response.json() as Turn['response'];
      const latency = Date.now() - startTime;

      // Record the turn
      const turn: Turn = {
        index: this.currentSession.turns.length,
        timestamp: new Date().toISOString(),
        request: req.body,
        response: responseBody,
        latency_ms: latency,
      };

      this.currentSession.turns.push(turn);
      this.options.onTurn(turn);

      if (this.options.autoSave) {
        this.saveSession();
      }

      // Forward response to client
      res.status(response.status).json(responseBody);
    } catch (error) {
      next(error);
    } finally {
      this.pendingRequests.delete(requestId);
    }
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      this.server = this.app.listen(this.options.port, () => {
        console.log(`Recording proxy started on port ${this.options.port}`);
        console.log(`Forwarding to ${this.options.target}`);
        console.log(`Session: ${this.currentSession.id}`);
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.server) {
        resolve();
        return;
      }

      this.saveSession();
      this.server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  saveSession(): string {
    const dir = this.options.outputDir;
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    const filename = `${this.currentSession.name}.json`;
    const filepath = join(dir, filename);
    writeFileSync(filepath, JSON.stringify(this.currentSession, null, 2));
    return filepath;
  }

  getSession(): Session {
    return this.currentSession;
  }

  newSession(name?: string): Session {
    if (this.currentSession.turns.length > 0) {
      this.saveSession();
    }
    this.options.sessionName = name ?? `session-${Date.now()}`;
    this.currentSession = this.createSession();
    return this.currentSession;
  }
}

/**
 * SDK hook for programmatic recording (no proxy needed)
 */
export class RecorderHook {
  private session: Session;
  private outputDir: string;

  constructor(name?: string, outputDir?: string) {
    this.outputDir = outputDir ?? './recordings';
    this.session = {
      id: `hook-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: name ?? `session-${Date.now()}`,
      recorded_at: new Date().toISOString(),
      provider: 'generic',
      turns: [],
    };
  }

  recordTurn(request: Turn['request'], response: Turn['response'], latencyMs: number): Turn {
    const turn: Turn = {
      index: this.session.turns.length,
      timestamp: new Date().toISOString(),
      request,
      response,
      latency_ms: latencyMs,
    };
    this.session.turns.push(turn);
    return turn;
  }

  save(): string {
    const dir = this.outputDir;
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const filename = `${this.session.name}.json`;
    const filepath = join(dir, filename);
    writeFileSync(filepath, JSON.stringify(this.session, null, 2));
    return filepath;
  }

  getSession(): Session {
    return this.session;
  }
}
