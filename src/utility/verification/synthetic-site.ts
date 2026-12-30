/**
 * Controlled local loopback synthetic web application for deterministic
 * Project Feature Map verification with Playwright (Work Package A).
 *
 * Security & isolation guarantees:
 * - Binds exclusively to 127.0.0.1 on an ephemeral port (port 0).
 * - Zero external network calls, zero CDNs, zero production cookies or PII.
 * - Deterministic HTML + minimal inline state transitions supporting:
 *   1. Entry navigation & workspace rendering (`/`)
 *   2. Order creation & reload persistence (`/orders/new`, `/orders`, `/api/orders`)
 *   3. Validation exception handling (empty item / non-positive quantity)
 *   4. Cancellation flow (discard draft cleanly without persisting)
 * - Optional fault injection flags for testing real failure detection.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface SyntheticOrderRecord {
  id: string
  item: string
  quantity: number
  note: string
}

export interface SyntheticSiteOptions {
  /** Optional fault injection: skip validation error to test failure detection. */
  brokenValidation?: boolean
  /** Optional fault injection: drop persistence across reloads to test persistence assertions. */
  brokenPersistence?: boolean
  /** Optional initial orders for deterministic fixtures. */
  initialOrders?: SyntheticOrderRecord[]
}

const activeSyntheticOrigins = new Set<string>()

/** Returns true if `origin` belongs to an active controlled synthetic fixture site. */
export function isKnownSyntheticSiteOrigin(origin: string | null | undefined): boolean {
  if (!origin) return false
  try {
    return activeSyntheticOrigins.has(new URL(origin).origin)
  } catch {
    return activeSyntheticOrigins.has(origin)
  }
}

export interface SyntheticSiteHandle {
  origin: string
  baseUrl: string
  port: number
  getOrders: () => SyntheticOrderRecord[]
  reset: () => void
  close: () => Promise<void>
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderLayout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; color: #111; background: #fafafa; }
    nav a { margin-right: 12px; color: #0b57d0; text-decoration: none; }
    .card { background: #fff; border: 1px solid #ddd; border-radius: 6px; padding: 16px; max-width: 560px; margin-top: 12px; }
    .row { margin-bottom: 12px; }
    label { display: block; font-weight: 600; margin-bottom: 4px; }
    input { width: 100%; padding: 6px 8px; box-sizing: border-box; }
    button { padding: 8px 14px; margin-right: 8px; cursor: pointer; }
    .error { color: #b00020; font-weight: 600; margin-top: 8px; }
    .status { color: #0f5132; font-weight: 600; margin-top: 8px; }
    .order-item { padding: 8px 0; border-bottom: 1px solid #eee; }
  </style>
</head>
<body>
  <nav>
    <a id="nav-home" href="/">Home</a>
    <a id="nav-new-order" href="/orders/new">New Order</a>
    <a id="nav-orders" href="/orders">Orders</a>
  </nav>
  ${body}
</body>
</html>`
}

function renderHomePage(orderCount: number): string {
  return renderLayout(
    'Verification Workbench',
    `<main class="card">
      <h1 id="page-title">Verification Workbench</h1>
      <p id="welcome-banner">Controlled loopback synthetic application ready.</p>
      <p id="order-count-badge">Persisted orders: ${orderCount}</p>
      <a id="cta-create-order" href="/orders/new">Create New Order</a>
    </main>`
  )
}

function renderNewOrderPage(options: { brokenValidation: boolean }): string {
  return renderLayout(
    'Create Order',
    `<main class="card">
      <h1 id="page-title">Create Order</h1>
      <form id="order-form" novalidate>
        <div class="row">
          <label for="item-name">Item Name</label>
          <input id="item-name" name="item" type="text" placeholder="Enter item name" />
        </div>
        <div class="row">
          <label for="quantity">Quantity</label>
          <input id="quantity" name="quantity" type="number" value="1" />
        </div>
        <div class="row">
          <label for="note">Note</label>
          <input id="note" name="note" type="text" placeholder="Optional note" />
        </div>
        <div>
          <button id="submit-btn" type="submit">Submit Order</button>
          <button id="cancel-btn" type="button">Cancel Draft</button>
        </div>
      </form>
      <div id="form-error" class="error" role="alert" hidden></div>
      <div id="order-status" class="status" role="status" hidden></div>
    </main>
    <script>
      const form = document.getElementById('order-form');
      const itemInput = document.getElementById('item-name');
      const qtyInput = document.getElementById('quantity');
      const noteInput = document.getElementById('note');
      const errorBox = document.getElementById('form-error');
      const statusBox = document.getElementById('order-status');
      const cancelBtn = document.getElementById('cancel-btn');

      cancelBtn.addEventListener('click', () => {
        itemInput.value = '';
        qtyInput.value = '1';
        noteInput.value = '';
        errorBox.hidden = true;
        errorBox.textContent = '';
        statusBox.hidden = false;
        statusBox.textContent = 'Draft cancelled';
      });

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        errorBox.hidden = true;
        errorBox.textContent = '';
        statusBox.hidden = true;
        statusBox.textContent = '';
        const item = itemInput.value.trim();
        const quantity = Number(qtyInput.value);
        const note = noteInput.value.trim();
        const res = await fetch('/api/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ item, quantity, note })
        });
        const data = await res.json();
        if (!res.ok) {
          errorBox.hidden = false;
          errorBox.textContent = data.error || 'Validation failed';
          return;
        }
        statusBox.hidden = false;
        statusBox.textContent = ${options.brokenValidation ? "'Submitted without validation'" : "'Created: ' + data.order.item + ' x' + data.order.quantity"};
      });
    </script>`
  )
}

function renderOrdersPage(orders: readonly SyntheticOrderRecord[]): string {
  const rows =
    orders.length === 0
      ? '<p id="empty-orders">No orders persisted yet.</p>'
      : orders
          .map(
            (order) =>
              `<li class="order-item" data-order-id="${escapeHtml(order.id)}">${escapeHtml(order.item)} x${order.quantity}${order.note ? ` (${escapeHtml(order.note)})` : ''}</li>`
          )
          .join('\n')
  return renderLayout(
    'Persisted Orders',
    `<main class="card">
      <h1 id="page-title">Persisted Orders</h1>
      <p id="orders-summary">Total orders: ${orders.length}</p>
      <ul id="orders-list">${rows}</ul>
    </main>`
  )
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > 64 * 1024) {
        rejectBody(new Error('Request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const parsed = text.trim() ? (JSON.parse(text) as unknown) : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          resolveBody({})
          return
        }
        resolveBody(parsed as Record<string, unknown>)
      } catch (err) {
        rejectBody(err)
      }
    })
    req.on('error', rejectBody)
  })
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(html)
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(JSON.stringify(payload))
}

/**
 * Starts the controlled loopback synthetic site strictly on 127.0.0.1:0.
 */
export async function startSyntheticVerificationSite(
  options: SyntheticSiteOptions = {}
): Promise<SyntheticSiteHandle> {
  const brokenValidation = options.brokenValidation === true
  const brokenPersistence = options.brokenPersistence === true
  const seedOrders = (options.initialOrders ?? []).map((item) => ({ ...item }))
  let orders: SyntheticOrderRecord[] = seedOrders.map((item) => ({ ...item }))
  let seq = orders.length

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = (req.method ?? 'GET').toUpperCase()

    if (method === 'GET' && pathname === '/') {
      sendHtml(res, 200, renderHomePage(orders.length))
      return
    }
    if (method === 'GET' && pathname === '/orders/new') {
      sendHtml(res, 200, renderNewOrderPage({ brokenValidation }))
      return
    }
    if (method === 'GET' && pathname === '/orders') {
      sendHtml(res, 200, renderOrdersPage(orders))
      return
    }
    if (method === 'GET' && pathname === '/api/orders') {
      sendJson(res, 200, { orders })
      return
    }
    if (method === 'POST' && pathname === '/api/orders') {
      try {
        const body = await readJsonBody(req)
        const item = typeof body.item === 'string' ? body.item.trim() : ''
        const quantity = typeof body.quantity === 'number' ? body.quantity : Number(body.quantity)
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : ''

        if (!brokenValidation && (!item || !Number.isFinite(quantity) || quantity <= 0)) {
          sendJson(res, 400, {
            error: 'Validation failed: item name and positive quantity are required'
          })
          return
        }

        seq += 1
        const created: SyntheticOrderRecord = {
          id: `ord_${seq}`,
          item: item || 'INVALID',
          quantity: Number.isFinite(quantity) ? quantity : 0,
          note
        }
        if (!brokenPersistence) {
          orders.push(created)
        }
        sendJson(res, 201, { order: created })
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid JSON' })
      }
      return
    }
    if (method === 'POST' && pathname === '/api/reset') {
      orders = seedOrders.map((item) => ({ ...item }))
      seq = orders.length
      sendJson(res, 200, { ok: true })
      return
    }

    sendHtml(res, 404, renderLayout('Not Found', '<main class="card"><h1>404 Not Found</h1></main>'))
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })

  const address = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${address.port}`
  activeSyntheticOrigins.add(origin)

  return {
    origin,
    baseUrl: origin,
    port: address.port,
    getOrders: () => orders.map((item) => ({ ...item })),
    reset: () => {
      orders = seedOrders.map((item) => ({ ...item }))
      seq = orders.length
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        activeSyntheticOrigins.delete(origin)
        server.close(() => resolveClose())
      })
  }
}
