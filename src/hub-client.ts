/**
 * PLATORIA PRINT AGENT — LIVE PUSH (PRINT HUB) CLIENT
 * ===================================================
 * Keeps one WebSocket open to the Platoria Print Hub (GET /api/hub/agent).
 * When a new KOT is queued the hub sends {"type":"jobs"} and the agent claims
 * immediately, so it no longer needs to poll every 2-6 seconds.
 *
 * Safe by design:
 *  - The socket carries no job data; jobs are still claimed over the normal HTTPS API.
 *  - If the socket is down (or this Node.js has no WebSocket), the agent simply keeps
 *    polling at the normal fast rate. Nothing is lost.
 *  - Uses Node's built-in WebSocket (Node 22+), no extra packages.
 */

import { Logger } from './logger';

type Listener = () => void;

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export class HubClient {
  private url: string;
  private token: string;
  private logger: Logger;
  private onJobs: Listener;
  private onStateChange: (connected: boolean) => void;

  private ws: any = null;
  private connected = false;
  private stopped = false;
  private retryMs = 2000;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;

  constructor(params: {
    baseUrl: string;
    token: string;
    logger: Logger;
    onJobs: Listener;
    onStateChange: (connected: boolean) => void;
  }) {
    this.url = params.baseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/api/hub/agent';
    this.token = params.token;
    this.logger = params.logger;
    this.onJobs = params.onJobs;
    this.onStateChange = params.onStateChange;
  }

  public static isSupported(): boolean {
    return typeof (globalThis as any).WebSocket === 'function';
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public start(): void {
    if (!HubClient.isSupported()) {
      this.logger.info('Live push not available on this Node.js version (needs Node 22+). Using polling only.');
      return;
    }
    this.stopped = false;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.reconnectTimer = null;
    this.pingTimer = null;
    try {
      this.ws?.close(1000, 'agent stopping');
    } catch {}
    this.ws = null;
    this.setConnected(false);
  }

  private setConnected(value: boolean): void {
    if (this.connected === value) return;
    this.connected = value;
    this.onStateChange(value);
  }

  private connect(): void {
    if (this.stopped) return;
    const WS = (globalThis as any).WebSocket;
    let ws: any;
    try {
      // The token goes in the subprotocol list (WebSocket clients cannot always set headers).
      ws = new WS(this.url, ['platoria-hub', 'agent.' + toBase64Url(this.token)]);
    } catch (err: any) {
      this.logger.debug(`Live push connect error: ${err?.message || err}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.retryMs = 2000;
      this.lastMessageAt = Date.now();
      this.setConnected(true);
      this.logger.info('✓ Live push connected: new KOTs print instantly (polling slowed down).');
      // Keep-alive so routers / proxies do not drop an idle connection.
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        try {
          ws.send('ping');
        } catch {}
        // No reply for 2 minutes: treat as dead and reconnect.
        if (Date.now() - this.lastMessageAt > 120000) {
          this.logger.warn('Live push silent for 2 minutes, reconnecting...');
          try {
            ws.close(4000, 'stale');
          } catch {}
        }
      }, 30000);
      // Catch anything queued while we were connecting.
      this.onJobs();
    };

    ws.onmessage = (event: any) => {
      this.lastMessageAt = Date.now();
      const text = typeof event.data === 'string' ? event.data : '';
      if (!text || text === 'pong') return;
      try {
        const msg = JSON.parse(text);
        if (msg?.type === 'jobs') {
          this.logger.debug(`Live push: new job signal (${msg.reason || 'queued'})`);
          this.onJobs();
        }
      } catch {
        // ignore anything that is not JSON
      }
    };

    const onDown = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.connected) this.logger.warn('Live push disconnected. Falling back to normal polling.');
      this.setConnected(false);
      this.scheduleReconnect();
    };
    ws.onclose = onDown;
    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
      onDown();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 60000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}
