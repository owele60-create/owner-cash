import {
  ALLOWED_CATEGORIES,
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_PASSWORD,
  ORDER_STATUSES,
  ROOT_DIR,
  SEED_DIR,
  SUPABASE_MEDIA_BUCKET,
  SUPABASE_SERVICE_KEY,
  SUPABASE_UPLOADS_BUCKET,
  SUPABASE_URL
} from './config.mjs';
import { hashPassword, sanitizeText, toPositiveInt } from './security.mjs';
import fs from 'node:fs';
import path from 'node:path';

const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', 'TU'];
function sortSizes(sizes) {
  return [...sizes].sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    const ia = SIZE_ORDER.indexOf(String(a).toUpperCase());
    const ib = SIZE_ORDER.indexOf(String(b).toUpperCase());
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return String(a).localeCompare(String(b), 'fr');
  });
}

function buildHeaders(extra = {}) {
  return {
    'User-Agent': 'drip-zone-221/1.0',
    apikey: SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
    ...extra
  };
}

async function sbFetch(relPath, options = {}) {
  const url = `${SUPABASE_URL}${relPath}`;
  const res = await fetch(url, {
    ...options,
    headers: buildHeaders(options.headers || {}),
    signal: options.signal || AbortSignal.timeout(15000)
  });
  return res;
}

async function sbJson(relPath, options = {}) {
  const res = await sbFetch(relPath, options);
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = text; }
  }
  if (!res.ok) {
    const code = json?.code || '';
    const msg = json?.message || json?.error || json?.hint || `Erreur Supabase (${res.status})`;
    const err = new Error(code === '23505' ? 'Cet email est déjà utilisé.' : msg);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return json;
}

async function sbRpc(fnName, params = {}) {
  return sbJson(`/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params)
  });
}

function hydrateProductRows(productRows, colorRows, variantRows) {
  const colorsByProduct = new Map();
  for (const c of colorRows) {
    if (!colorsByProduct.has(c.product_id)) colorsByProduct.set(c.product_id, []);
    colorsByProduct.get(c.product_id).push(c);
  }
  const variantsByColor = new Map();
  for (const v of variantRows) {
    if (!variantsByColor.has(v.color_id)) variantsByColor.set(v.color_id, []);
    variantsByColor.get(v.color_id).push(v);
  }

  return productRows.map((productRow) => {
    const pColors = colorsByProduct.get(productRow.id) || [];
    let totalStock = 0;
    const colors = pColors.map((c) => {
      let images = [];
      try { images = JSON.parse(c.images_json); } catch { images = []; }
      const rawVars = variantsByColor.get(c.id) || [];
      const sortedOrder = sortSizes(rawVars.map((v) => v.size));
      const variants = sortedOrder.map((sz) => rawVars.find((v) => v.size === sz)).filter(Boolean);
      for (const v of variants) totalStock += Number(v.stock || 0);
      return {
        id: c.id,
        name: c.name,
        hex: c.hex,
        images,
        sort_order: c.sort_order,
        variants
      };
    });
    const primaryImage = colors[0]?.images?.[0] || '/img/balaclava-hoodie-noir.png';
    return {
      ...productRow,
      active: Boolean(productRow.active),
      featured: Boolean(productRow.featured),
      primary_image: primaryImage,
      total_stock: totalStock,
      colors
    };
  });
}

function cleanPostgrestFilterTerm(str) {
  return String(str || '').replace(/[,()*]/g, ' ').trim();
}

export function createSupabaseStore() {
  let seedPromise = null;

  async function ensureSeeded() {
    if (!seedPromise) {
      seedPromise = (async () => {
        const existingAdmins = await sbJson('/rest/v1/admins?select=id&limit=1');
        if (!Array.isArray(existingAdmins) || existingAdmins.length === 0) {
          try {
            await sbJson('/rest/v1/admins', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
              body: JSON.stringify({
                email: DEFAULT_ADMIN_EMAIL,
                name: 'Direction DRIP ZONE 221',
                role: 'owner',
                password_hash: hashPassword(DEFAULT_ADMIN_PASSWORD),
                active: 1
              })
            });
          } catch (err) {
            if (err.code !== '23505') throw err;
          }
        }

        const seedFile = path.join(SEED_DIR, 'seed.json');
        if (!fs.existsSync(seedFile)) return;

        const existingSettings = await sbJson('/rest/v1/settings?select=key&limit=1');
        const existingTemplates = await sbJson('/rest/v1/email_templates?select=key&limit=1');
        const existingProducts = await sbJson('/rest/v1/products?select=id&limit=1');
        if (
          existingSettings?.length > 0 &&
          existingTemplates?.length > 0 &&
          existingProducts?.length > 0
        ) {
          return;
        }

        const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
        if ((!existingSettings || existingSettings.length === 0) && seed.settings) {
          const rows = Object.entries(seed.settings).map(([key, val]) => ({
            key,
            value_json: JSON.stringify(val)
          }));
          await sbJson('/rest/v1/settings?on_conflict=key', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Prefer: 'resolution=merge-duplicates,return=minimal'
            },
            body: JSON.stringify(rows)
          });
        }

        if ((!existingTemplates || existingTemplates.length === 0) && Array.isArray(seed.email_templates)) {
          await sbJson('/rest/v1/email_templates?on_conflict=key', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Prefer: 'resolution=merge-duplicates,return=minimal'
            },
            body: JSON.stringify(seed.email_templates)
          });
        }

        if ((!existingProducts || existingProducts.length === 0) && Array.isArray(seed.products)) {
          for (const p of seed.products) {
            const colors = (p.colors || []).map((c) => ({
              name: c.name,
              hex: c.hex || '#171714',
              images: c.images || [],
              variants: (p.sizes || []).map((s) => ({
                size: s.size,
                stock: s.stock,
                sku: ''
              }))
            }));
            await sbRpc('dz_create_product', {
              p_data: {
                name: p.name,
                category: p.category,
                description: p.description,
                price: p.price,
                compare_at_price: p.compare_at_price,
                active: p.active ?? 1,
                featured: p.featured ?? 1,
                sort_order: p.sort_order ?? 0,
                colors
              }
            });
          }
        }
      })().catch((err) => {
        seedPromise = null;
        throw err;
      });
    }
    return seedPromise;
  }

  async function healthCheck() {
    try {
      await sbJson('/rest/v1/settings?select=key&limit=1');
      return true;
    } catch {
      return false;
    }
  }

  async function getSettings() {
    const rows = await sbJson('/rest/v1/settings?select=key,value_json');
    const out = {};
    for (const r of rows || []) {
      try { out[r.key] = JSON.parse(r.value_json); } catch { out[r.key] = r.value_json; }
    }
    return out;
  }

  async function saveSettings(patch) {
    const now = new Date().toISOString();
    const rows = Object.entries(patch || {}).map(([key, val]) => ({
      key,
      value_json: JSON.stringify(val),
      updated_at: now
    }));
    if (rows.length) {
      await sbJson('/rest/v1/settings?on_conflict=key', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify(rows)
      });
    }
    return getSettings();
  }

  async function listProducts({ activeOnly = false, category = '' } = {}) {
    const params = new URLSearchParams({ select: '*', order: 'sort_order.asc,id.asc' });
    if (activeOnly) params.set('active', 'eq.1');
    if (category && category !== 'Tout') params.set('category', `eq.${category}`);
    const products = await sbJson(`/rest/v1/products?${params.toString()}`);
    if (!products?.length) return [];
    const ids = products.map((p) => p.id).join(',');
    const [colors, variants] = await Promise.all([
      sbJson(`/rest/v1/product_colors?select=*&product_id=in.(${ids})&order=sort_order.asc,id.asc`),
      sbJson(`/rest/v1/product_variants?select=*&product_id=in.(${ids})&order=id.asc`)
    ]);
    return hydrateProductRows(products, colors || [], variants || []);
  }

  async function getProductById(id) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || numId <= 0) return null;
    const rows = await sbJson(`/rest/v1/products?select=*&id=eq.${numId}&limit=1`);
    if (!rows?.length) return null;
    const [colors, variants] = await Promise.all([
      sbJson(`/rest/v1/product_colors?select=*&product_id=eq.${numId}&order=sort_order.asc,id.asc`),
      sbJson(`/rest/v1/product_variants?select=*&product_id=eq.${numId}&order=id.asc`)
    ]);
    return hydrateProductRows(rows, colors || [], variants || [])[0] || null;
  }

  async function createProduct(data) {
    const productId = await sbRpc('dz_create_product', { p_data: data || {} });
    return getProductById(productId);
  }

  async function updateProduct(id, data) {
    const productId = await sbRpc('dz_update_product', { p_id: Number(id), p_data: data || {} });
    await cleanupOrphanUploads();
    return getProductById(productId);
  }

  async function duplicateProduct(id) {
    const src = await getProductById(id);
    if (!src) throw new Error('Produit introuvable.');
    return createProduct({
      name: `${src.name} (Copie)`,
      category: src.category,
      description: src.description,
      price: src.price,
      compare_at_price: src.compare_at_price,
      active: false,
      featured: false,
      sort_order: src.sort_order + 1,
      colors: src.colors.map((c) => ({
        name: c.name,
        hex: c.hex,
        images: c.images,
        variants: c.variants.map((v) => ({
          size: v.size,
          stock: v.stock,
          sku: ''
        }))
      }))
    });
  }

  async function deleteProduct(id) {
    const existing = await getProductById(id);
    if (!existing) throw new Error('Produit introuvable.');
    await sbJson(`/rest/v1/products?id=eq.${existing.id}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
    await cleanupOrphanUploads();
    return true;
  }

  async function cleanupOrphanUploads() {
    try {
      const listRes = await sbFetch(`/storage/v1/object/list/${SUPABASE_UPLOADS_BUCKET}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: '', limit: 1000 })
      });
      if (!listRes.ok) return;
      const objects = await listRes.json().catch(() => []);
      if (!Array.isArray(objects) || !objects.length) return;

      const [colorRows, orderImgs] = await Promise.all([
        sbJson('/rest/v1/product_colors?select=images_json'),
        sbJson('/rest/v1/order_items?select=image')
      ]);

      const referenced = new Set();
      for (const r of colorRows || []) {
        try {
          const arr = JSON.parse(r.images_json);
          for (const u of arr) {
            if (typeof u === 'string' && u.startsWith('/uploads/')) {
              referenced.add(path.basename(u));
            }
          }
        } catch { /* ignore */ }
      }
      for (const r of orderImgs || []) {
        if (typeof r.image === 'string' && r.image.startsWith('/uploads/')) {
          referenced.add(path.basename(r.image));
        }
      }

      const orphans = objects
        .map((o) => o?.name)
        .filter((name) => name && name !== '.emptyFolderPlaceholder' && !referenced.has(name));
      if (!orphans.length) return;

      await sbFetch(`/storage/v1/object/${SUPABASE_UPLOADS_BUCKET}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefixes: orphans })
      });
    } catch { /* ignore cleanup errors */ }
  }

  async function saveUpload(filename, buffer, mime) {
    const cleanName = path.basename(filename);
    const res = await sbFetch(
      `/storage/v1/object/${SUPABASE_UPLOADS_BUCKET}/${encodeURIComponent(cleanName)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': mime,
          'x-upsert': 'true'
        },
        body: buffer
      }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Échec upload Supabase Storage (${res.status}): ${txt}`);
    }
    return {
      url: `/uploads/${cleanName}`,
      storage_url: `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_UPLOADS_BUCKET}/${encodeURIComponent(cleanName)}`
    };
  }

  async function readUpload(filename) {
    const cleanName = path.basename(filename);
    if (!cleanName || !/^[a-zA-Z0-9._-]+$/.test(cleanName)) return null;
    const res = await sbFetch(
      `/storage/v1/object/${SUPABASE_UPLOADS_BUCKET}/${encodeURIComponent(cleanName)}`,
      { method: 'GET' }
    );
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arr),
      contentType: res.headers.get('content-type') || 'application/octet-stream'
    };
  }

  async function createOrderAtomic(payload, idempotencyKey) {
    return sbRpc('dz_create_order_atomic', {
      p_payload: payload || {},
      p_idempotency_key: idempotencyKey || null
    });
  }

  async function setOrderPaymentToken(orderId, provider, token) {
    await sbJson(`/rest/v1/orders?id=eq.${Number(orderId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        payment_provider: String(provider || ''),
        payment_token: String(token || ''),
        updated_at: new Date().toISOString()
      })
    });
  }

  async function findOrderByPaymentRef({ txRef = '', orderNumber = '' } = {}) {
    const cleanRef = String(txRef || '').trim();
    const rawOrderNum = String(orderNumber || '').trim().toUpperCase();
    const derivedOrderNum =
      rawOrderNum || ((cleanRef.match(/^(DZ221-\d+)/i) || [])[1] || '').toUpperCase();

    if (cleanRef) {
      const rows = await sbJson(
        `/rest/v1/orders?select=*&payment_token=eq.${encodeURIComponent(cleanRef)}&limit=1`
      );
      if (rows?.length) return rows[0];
    }
    if (derivedOrderNum) {
      const rows = await sbJson(
        `/rest/v1/orders?select=*&number=eq.${encodeURIComponent(derivedOrderNum)}&limit=1`
      );
      if (rows?.length) return rows[0];
    }
    return null;
  }

  async function findOrderByPayoutRef(payoutRef) {
    const clean = String(payoutRef || '').trim();
    if (!clean) return null;
    const rows = await sbJson(
      `/rest/v1/orders?select=id&payout_ref=eq.${encodeURIComponent(clean)}&limit=1`
    );
    return rows?.[0] || null;
  }

  async function applyDexpayPaymentResult(params) {
    return sbRpc('dz_apply_dexpay_payment_result', { p_payload: params || {} });
  }

  async function claimOrderPayout(orderId) {
    return sbRpc('dz_claim_order_payout', { p_order_id: Number(orderId) });
  }

  async function finalizeOrderPayout(orderId, { ok, ref = '', error = '' }) {
    await sbRpc('dz_finalize_order_payout', {
      p_order_id: Number(orderId),
      p_ok: Boolean(ok),
      p_ref: String(ref || ''),
      p_error: String(error || '')
    });
  }

  async function getOrderDetails(id) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || numId <= 0) return null;
    const orders = await sbJson(`/rest/v1/orders?select=*&id=eq.${numId}&limit=1`);
    if (!orders?.length) return null;
    const [items, history] = await Promise.all([
      sbJson(`/rest/v1/order_items?select=*&order_id=eq.${numId}&order=id.asc`),
      sbJson(`/rest/v1/order_history?select=*&order_id=eq.${numId}&order=id.desc`)
    ]);
    return { ...orders[0], items: items || [], history: history || [] };
  }

  async function listOrders({ q = '', status = '', from = '', to = '' } = {}) {
    const params = new URLSearchParams({ select: '*', order: 'id.desc', limit: '200' });
    if (status && ORDER_STATUSES.includes(status)) {
      params.set('status', `eq.${status}`);
    }
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
      params.append('created_at', `gte.${from}T00:00:00.000Z`);
    }
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
      params.append('created_at', `lte.${to}T23:59:59.999Z`);
    }
    const cleanQ = cleanPostgrestFilterTerm(q);
    if (cleanQ) {
      params.set(
        'or',
        `(number.ilike.*${cleanQ}*,customer_name.ilike.*${cleanQ}*,customer_email.ilike.*${cleanQ}*,customer_phone.ilike.*${cleanQ}*)`
      );
    }
    const rows = await sbJson(`/rest/v1/orders?${params.toString()}`);
    if (!rows?.length) return [];
    const ids = rows.map((o) => o.id).join(',');
    const allItems = await sbJson(`/rest/v1/order_items?select=*&order_id=in.(${ids})&order=id.asc`);
    const byOrder = new Map();
    for (const it of allItems || []) {
      if (!byOrder.has(it.order_id)) byOrder.set(it.order_id, []);
      byOrder.get(it.order_id).push(it);
    }
    return rows.map((o) => ({ ...o, items: byOrder.get(o.id) || [] }));
  }

  async function updateOrderAdmin(id, patch, actorEmail) {
    return sbRpc('dz_update_order_admin', {
      p_order_id: Number(id),
      p_patch: patch || {},
      p_actor_email: String(actorEmail || 'système')
    });
  }

  async function deleteOrderAdmin(id) {
    return sbRpc('dz_delete_order_admin', { p_order_id: Number(id) });
  }

  async function addOrderHistory(orderId, action, oldStatus, newStatus, note, actorEmail) {
    await sbJson('/rest/v1/order_history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        order_id: Number(orderId),
        action: String(action || ''),
        old_status: oldStatus ?? null,
        new_status: newStatus ?? null,
        note: String(note || ''),
        actor_email: String(actorEmail || 'système')
      })
    });
  }

  async function getCustomerBasic(customerId) {
    if (!customerId) return null;
    const rows = await sbJson(
      `/rest/v1/customers?select=name,email,phone&id=eq.${Number(customerId)}&limit=1`
    );
    return rows?.[0] || null;
  }

  async function listCustomers(q = '') {
    return sbRpc('dz_list_customers_with_stats', { p_query: String(q || '') });
  }

  async function updateCustomer(id, body) {
    const cid = Number(id);
    const name = sanitizeText(body.name, 120);
    const email = sanitizeText(body.email, 160).toLowerCase();
    const rows = await sbJson(`/rest/v1/customers?id=eq.${cid}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({
        name,
        email,
        phone: sanitizeText(body.phone, 40),
        address: sanitizeText(body.address, 300),
        city: sanitizeText(body.city, 80),
        notes: sanitizeText(body.notes, 500),
        updated_at: new Date().toISOString()
      })
    });
    return rows?.[0] || null;
  }

  async function deleteCustomer(id) {
    const cid = Number(id);
    const existingOrders = await sbJson(`/rest/v1/orders?select=id&customer_id=eq.${cid}&limit=1`);
    if (existingOrders?.length > 0) {
      const err = new Error('Impossible de supprimer un client ayant des commandes existantes.');
      err.status = 409;
      throw err;
    }
    await sbJson(`/rest/v1/customers?id=eq.${cid}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
    return true;
  }

  async function createMessage({ name, email, phone, subject, body }) {
    const rows = await sbJson('/rest/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ name, email, phone, subject, body })
    });
    return Number(rows?.[0]?.id || 0);
  }

  async function listMessages() {
    return (await sbJson('/rest/v1/messages?select=*&order=id.desc&limit=200')) || [];
  }

  async function markMessageRead(id, isRead) {
    const rows = await sbJson(`/rest/v1/messages?id=eq.${Number(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ is_read: isRead ? 1 : 0 })
    });
    return rows?.[0] || null;
  }

  async function deleteMessage(id) {
    await sbJson(`/rest/v1/messages?id=eq.${Number(id)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
  }

  async function listEmailTemplates() {
    return (await sbJson('/rest/v1/email_templates?select=*&order=key.asc')) || [];
  }

  async function updateEmailTemplate(key, { subject, body }) {
    const rows = await sbJson(`/rest/v1/email_templates?key=eq.${encodeURIComponent(key)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({
        subject,
        body,
        updated_at: new Date().toISOString()
      })
    });
    return rows?.[0] || null;
  }

  async function insertAnalyticsEvent({ event_type, visitor_id, product_id, meta }) {
    await sbJson('/rest/v1/analytics_events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        event_type,
        visitor_id: visitor_id || '',
        product_id: product_id || null,
        meta_json: JSON.stringify(meta || {})
      })
    });
  }

  async function resetAnalytics() {
    await sbJson('/rest/v1/analytics_events?id=gte.0', {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
  }

  async function getAdminByEmail(email) {
    const rows = await sbJson(
      `/rest/v1/admins?select=*&email=eq.${encodeURIComponent(String(email || '').toLowerCase())}&limit=1`
    );
    return rows?.[0] || null;
  }

  async function getAdminById(id) {
    const rows = await sbJson(`/rest/v1/admins?select=*&id=eq.${Number(id)}&limit=1`);
    return rows?.[0] || null;
  }

  async function updateAdminPassword(adminId, passwordHash) {
    await sbJson(`/rest/v1/admins?id=eq.${Number(adminId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ password_hash: passwordHash })
    });
  }

  async function touchAdminLastLogin(adminId) {
    await sbJson(`/rest/v1/admins?id=eq.${Number(adminId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ last_login_at: new Date().toISOString() })
    });
  }

  async function createSession({ tokenHash, adminId, csrfToken, expiresAt }) {
    await sbJson(`/rest/v1/sessions?expires_at=lt.${Date.now()}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
    await sbJson('/rest/v1/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        token_hash: tokenHash,
        admin_id: adminId,
        csrf_token: csrfToken,
        expires_at: expiresAt
      })
    });
  }

  async function getSession(tokenHash) {
    const rows = await sbJson(
      `/rest/v1/sessions?select=token_hash,csrf_token,expires_at,admin_id,admins(email,name,role,active)&token_hash=eq.${encodeURIComponent(tokenHash)}&limit=1`
    );
    const row = rows?.[0];
    if (!row || !row.admins) return null;
    if (!row.admins.active || Number(row.expires_at) < Date.now()) {
      await deleteSession(tokenHash);
      return null;
    }
    return {
      token_hash: row.token_hash,
      csrf_token: row.csrf_token,
      expires_at: Number(row.expires_at),
      admin_id: row.admin_id,
      email: row.admins.email,
      name: row.admins.name,
      role: row.admins.role,
      active: row.admins.active
    };
  }

  async function deleteSession(tokenHash) {
    await sbJson(`/rest/v1/sessions?token_hash=eq.${encodeURIComponent(tokenHash)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
  }

  async function listAdmins() {
    return (
      (await sbJson(
        '/rest/v1/admins?select=id,email,name,role,active,created_at,last_login_at&order=id.asc'
      )) || []
    );
  }

  async function createAdmin({ email, name, role, passwordHash }) {
    const rows = await sbJson('/rest/v1/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ email, name, role, password_hash: passwordHash, active: 1 })
    });
    const u = rows?.[0];
    if (!u) return null;
    const { password_hash, ...safe } = u;
    return safe;
  }

  async function updateAdmin(id, { role, active, name }) {
    await sbJson(`/rest/v1/admins?id=eq.${Number(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ role, active, name })
    });
  }

  async function deleteAdmin(id) {
    await sbJson(`/rest/v1/admins?id=eq.${Number(id)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
  }

  async function recordAudit(actor, action, targetType = '', targetId = '', details = {}) {
    await sbJson('/rest/v1/audit_logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        actor_email: actor?.email || 'système',
        actor_role: actor?.role || 'system',
        action,
        target_type: targetType,
        target_id: String(targetId || ''),
        details_json: JSON.stringify(details || {})
      })
    });
  }

  async function listAuditLogs() {
    return (await sbJson('/rest/v1/audit_logs?select=*&order=id.desc&limit=200')) || [];
  }

  async function getDashboardData(period = 'day') {
    return sbRpc('dz_get_dashboard_data', { p_period: String(period || 'day') });
  }

  async function getAdminBadges() {
    const [pendingRes, unreadRes] = await Promise.all([
      sbFetch("/rest/v1/orders?select=id&status=eq.En%20attente", {
        method: 'HEAD',
        headers: { Prefer: 'count=exact' }
      }),
      sbFetch('/rest/v1/messages?select=id&is_read=eq.0', {
        method: 'HEAD',
        headers: { Prefer: 'count=exact' }
      })
    ]);
    const parseCount = (res) => {
      const cr = res.headers.get('content-range') || '';
      const part = cr.split('/')[1];
      return part && /^\d+$/.test(part) ? Number(part) : 0;
    };
    return {
      pending_orders: parseCount(pendingRes),
      unread_messages: parseCount(unreadRes)
    };
  }

  return {
    driver: 'supabase',
    ensureSeeded,
    healthCheck,
    getSettings,
    saveSettings,
    listProducts,
    getProductById,
    createProduct,
    updateProduct,
    duplicateProduct,
    deleteProduct,
    saveUpload,
    readUpload,
    createOrderAtomic,
    setOrderPaymentToken,
    findOrderByPaymentRef,
    findOrderByPayoutRef,
    applyDexpayPaymentResult,
    claimOrderPayout,
    finalizeOrderPayout,
    getOrderDetails,
    listOrders,
    updateOrderAdmin,
    deleteOrderAdmin,
    addOrderHistory,
    getCustomerBasic,
    listCustomers,
    updateCustomer,
    deleteCustomer,
    createMessage,
    listMessages,
    markMessageRead,
    deleteMessage,
    listEmailTemplates,
    updateEmailTemplate,
    insertAnalyticsEvent,
    resetAnalytics,
    getAdminByEmail,
    getAdminById,
    updateAdminPassword,
    touchAdminLastLogin,
    createSession,
    getSession,
    deleteSession,
    listAdmins,
    createAdmin,
    updateAdmin,
    deleteAdmin,
    recordAudit,
    listAuditLogs,
    getDashboardData,
    getAdminBadges
  };
}
