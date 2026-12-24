import fs from 'node:fs';
import path from 'node:path';
import { ORDER_STATUSES, UPLOADS_DIR } from './config.mjs';
import {
  applyDexpayPaymentResult,
  claimOrderPayout,
  createOrderAtomic,
  createProduct,
  deleteOrderAdmin,
  deleteProduct,
  duplicateProduct,
  finalizeOrderPayout,
  findOrderByPaymentRef,
  getDashboardData,
  getDb,
  getOrderDetails,
  getProductById,
  getSettings,
  listProducts,
  recordAudit,
  saveSettings,
  setOrderPaymentToken,
  updateOrderAdmin,
  updateProduct
} from './db.mjs';
import { sanitizeText } from './security.mjs';

export function createSqliteStore(dbPath) {
  const db = getDb(dbPath);

  return {
    driver: 'sqlite',
    db,
    ensureSeeded() {},
    healthCheck() {
      const row = db.prepare('SELECT 1 AS ok').get();
      return Boolean(row?.ok);
    },
    getSettings: () => getSettings(db),
    saveSettings: (patch) => saveSettings(db, patch),
    listProducts: (opts) => listProducts(db, opts),
    getProductById: (id) => getProductById(db, id),
    createProduct: (data) => createProduct(db, data),
    updateProduct: (id, data) => updateProduct(db, id, data),
    duplicateProduct: (id) => duplicateProduct(db, id),
    deleteProduct: (id) => deleteProduct(db, id),
    saveUpload(filename, buffer) {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      const cleanName = path.basename(filename);
      fs.writeFileSync(path.join(UPLOADS_DIR, cleanName), buffer);
      return { url: `/uploads/${cleanName}` };
    },
    readUpload(filename) {
      const cleanName = path.basename(filename);
      if (!cleanName || !/^[a-zA-Z0-9._-]+$/.test(cleanName)) return null;
      const fullPath = path.resolve(UPLOADS_DIR, cleanName);
      if (!fullPath.startsWith(path.resolve(UPLOADS_DIR)) || !fs.existsSync(fullPath)) return null;
      const ext = path.extname(fullPath).toLowerCase();
      const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
      return {
        buffer: fs.readFileSync(fullPath),
        contentType: mimeMap[ext] || 'application/octet-stream'
      };
    },
    createOrderAtomic: (payload, idemKey) => createOrderAtomic(db, payload, idemKey),
    setOrderPaymentToken: (orderId, provider, token) => setOrderPaymentToken(db, orderId, provider, token),
    findOrderByPaymentRef: (opts) => findOrderByPaymentRef(db, opts),
    findOrderByPayoutRef: (payoutRef) =>
      db.prepare('SELECT id FROM orders WHERE payout_ref = ?').get(String(payoutRef || '')) || null,
    applyDexpayPaymentResult: (params) => applyDexpayPaymentResult(db, params),
    claimOrderPayout: (orderId) => claimOrderPayout(db, orderId),
    finalizeOrderPayout: (orderId, opts) => finalizeOrderPayout(db, orderId, opts),
    getOrderDetails: (id) => getOrderDetails(db, id),
    listOrders({ q = '', status = '', from = '', to = '' } = {}) {
      const clauses = [];
      const params = [];
      if (status && ORDER_STATUSES.includes(status)) {
        clauses.push('status = ?');
        params.push(status);
      }
      if (from) {
        clauses.push('date(created_at) >= date(?)');
        params.push(from);
      }
      if (to) {
        clauses.push('date(created_at) <= date(?)');
        params.push(to);
      }
      if (q) {
        clauses.push(
          '(LOWER(number) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(customer_email) LIKE ? OR LOWER(customer_phone) LIKE ?)'
        );
        const like = `%${q.toLowerCase()}%`;
        params.push(like, like, like, like);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT * FROM orders ${where} ORDER BY id DESC LIMIT 200`).all(...params);
      const itemStmt = db.prepare('SELECT * FROM order_items WHERE order_id = ?');
      return rows.map((o) => ({ ...o, items: itemStmt.all(o.id) }));
    },
    updateOrderAdmin: (id, patch, actorEmail) => updateOrderAdmin(db, id, patch, actorEmail),
    deleteOrderAdmin: (id) => deleteOrderAdmin(db, id),
    addOrderHistory(orderId, action, oldStatus, newStatus, note, actorEmail) {
      db.prepare(
        'INSERT INTO order_history (order_id, action, old_status, new_status, note, actor_email) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(orderId, action, oldStatus, newStatus, note, actorEmail);
    },
    getCustomerBasic(customerId) {
      if (!customerId) return null;
      return db.prepare('SELECT name, email, phone FROM customers WHERE id = ?').get(customerId) || null;
    },
    listCustomers(q = '') {
      const cleanQ = sanitizeText(q, 100).toLowerCase();
      const where = cleanQ
        ? 'WHERE LOWER(c.name) LIKE ? OR LOWER(c.email) LIKE ? OR LOWER(c.phone) LIKE ?'
        : '';
      const params = cleanQ ? [`%${cleanQ}%`, `%${cleanQ}%`, `%${cleanQ}%`] : [];
      return db
        .prepare(
          `SELECT c.*,
                  COUNT(o.id) AS orders_count,
                  COALESCE(SUM(CASE WHEN o.status NOT IN ('Annulée','Remboursée') THEN o.total ELSE 0 END), 0) AS total_spent
           FROM customers c
           LEFT JOIN orders o ON o.customer_id = c.id
           ${where}
           GROUP BY c.id
           ORDER BY total_spent DESC, c.id DESC`
        )
        .all(...params);
    },
    updateCustomer(id, body) {
      const cid = Number(id);
      const name = sanitizeText(body.name, 120);
      const email = sanitizeText(body.email, 160).toLowerCase();
      db.prepare(
        "UPDATE customers SET name = ?, email = ?, phone = ?, address = ?, city = ?, notes = ?, updated_at = datetime('now') WHERE id = ?"
      ).run(
        name,
        email,
        sanitizeText(body.phone, 40),
        sanitizeText(body.address, 300),
        sanitizeText(body.city, 80),
        sanitizeText(body.notes, 500),
        cid
      );
      return db.prepare('SELECT * FROM customers WHERE id = ?').get(cid);
    },
    deleteCustomer(id) {
      const cid = Number(id);
      const hasOrders = db.prepare('SELECT COUNT(*) AS c FROM orders WHERE customer_id = ?').get(cid).c;
      if (hasOrders > 0) {
        const err = new Error('Impossible de supprimer un client ayant des commandes existantes.');
        err.status = 409;
        throw err;
      }
      db.prepare('DELETE FROM customers WHERE id = ?').run(cid);
      return true;
    },
    createMessage({ name, email, phone, subject, body }) {
      const info = db
        .prepare('INSERT INTO messages (name, email, phone, subject, body) VALUES (?, ?, ?, ?, ?)')
        .run(name, email, phone, subject, body);
      return Number(info.lastInsertRowid);
    },
    listMessages: () => db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT 200').all(),
    markMessageRead(id, isRead) {
      const mid = Number(id);
      db.prepare('UPDATE messages SET is_read = ? WHERE id = ?').run(isRead ? 1 : 0, mid);
      return db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
    },
    deleteMessage(id) {
      db.prepare('DELETE FROM messages WHERE id = ?').run(Number(id));
    },
    listEmailTemplates: () => db.prepare('SELECT * FROM email_templates ORDER BY key ASC').all(),
    updateEmailTemplate(key, { subject, body }) {
      db.prepare(
        "UPDATE email_templates SET subject = ?, body = ?, updated_at = datetime('now') WHERE key = ?"
      ).run(subject, body, key);
      return db.prepare('SELECT * FROM email_templates WHERE key = ?').get(key);
    },
    insertAnalyticsEvent({ event_type, visitor_id, product_id, meta }) {
      db.prepare(
        'INSERT INTO analytics_events (event_type, visitor_id, product_id, meta_json) VALUES (?, ?, ?, ?)'
      ).run(event_type, visitor_id, product_id, JSON.stringify(meta || {}));
    },
    resetAnalytics() {
      db.prepare('DELETE FROM analytics_events').run();
    },
    getAdminByEmail(email) {
      return db.prepare('SELECT * FROM admins WHERE email = ?').get(email) || null;
    },
    getAdminById(id) {
      return db.prepare('SELECT * FROM admins WHERE id = ?').get(Number(id)) || null;
    },
    updateAdminPassword(adminId, passwordHash) {
      db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(passwordHash, adminId);
    },
    touchAdminLastLogin(adminId) {
      db.prepare("UPDATE admins SET last_login_at = datetime('now') WHERE id = ?").run(adminId);
    },
    createSession({ tokenHash, adminId, csrfToken, expiresAt }) {
      db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
      db.prepare(
        'INSERT INTO sessions (token_hash, admin_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)'
      ).run(tokenHash, adminId, csrfToken, expiresAt);
    },
    getSession(tokenHash) {
      const row = db
        .prepare(
          `SELECT s.token_hash, s.csrf_token, s.expires_at,
                  a.id AS admin_id, a.email, a.name, a.role, a.active
           FROM sessions s
           JOIN admins a ON a.id = s.admin_id
           WHERE s.token_hash = ?`
        )
        .get(tokenHash);
      if (!row) return null;
      if (!row.active || row.expires_at < Date.now()) {
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
        return null;
      }
      return row;
    },
    deleteSession(tokenHash) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    },
    listAdmins: () =>
      db.prepare('SELECT id, email, name, role, active, created_at, last_login_at FROM admins ORDER BY id ASC').all(),
    createAdmin({ email, name, role, passwordHash }) {
      const info = db
        .prepare('INSERT INTO admins (email, name, role, password_hash, active) VALUES (?, ?, ?, ?, 1)')
        .run(email, name, role, passwordHash);
      return db
        .prepare('SELECT id, email, name, role, active, created_at FROM admins WHERE id = ?')
        .get(info.lastInsertRowid);
    },
    updateAdmin(id, { role, active, name }) {
      db.prepare('UPDATE admins SET role = ?, active = ?, name = ? WHERE id = ?').run(role, active, name, Number(id));
    },
    deleteAdmin(id) {
      db.prepare('DELETE FROM admins WHERE id = ?').run(Number(id));
    },
    recordAudit: (actor, action, targetType, targetId, details) =>
      recordAudit(db, actor, action, targetType, targetId, details),
    listAuditLogs: () => db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200').all(),
    getDashboardData: (period) => getDashboardData(db, period),
    getAdminBadges() {
      const pendingOrders = db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'En attente'").get().c;
      const unreadMessages = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE is_read = 0').get().c;
      return { pending_orders: pendingOrders, unread_messages: unreadMessages };
    }
  };
}
