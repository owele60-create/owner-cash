import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_DIR, SUPABASE_MEDIA_BUCKET, SUPABASE_SERVICE_KEY, SUPABASE_URL } from '../src/config.mjs';

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY requis.');
  process.exit(1);
}

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

async function uploadDir(subDir) {
  const dir = path.join(PUBLIC_DIR, subDir);
  if (!fs.existsSync(dir)) return;
  for (const file of fs.readdirSync(dir)) {
    const fullPath = path.join(dir, file);
    if (!fs.statSync(fullPath).isFile()) continue;
    const ext = path.extname(file).toLowerCase();
    const mime = MIME_MAP[ext] || 'application/octet-stream';
    const key = `${subDir}/${file}`;
    const buf = fs.readFileSync(fullPath);
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${SUPABASE_MEDIA_BUCKET}/${key}`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': mime,
        'x-upsert': 'true'
      },
      body: buf
    });
    if (!res.ok) {
      throw new Error(`Échec upload ${key}: ${res.status} ${await res.text()}`);
    }
    console.log(`✓ ${key} (${buf.length} octets)`);
  }
}

await uploadDir('img');
await uploadDir('media');
console.log('Synchronisation media -> Supabase Storage terminée.');
