// Usage: npm run add-video -- /path/to/video.mp4 "Optional title"
// Same as uploading in the dashboard, but useful for very large files already on the server.
import fs from 'node:fs';
import path from 'node:path';
import { addVideo, newVideoId, videoDir, queueEncode, VIDEO_EXT } from '../server/videos.js';

const [input, title] = process.argv.slice(2);
if (!input || !fs.existsSync(input) || !VIDEO_EXT.test(input)) {
  console.error('Usage: npm run add-video -- /path/to/video.mp4 "Optional title"');
  process.exit(1);
}
const id = newVideoId();
fs.mkdirSync(videoDir(id), { recursive: true });
const ext = path.extname(input).toLowerCase();
fs.copyFileSync(input, path.join(videoDir(id), `source${ext}`));
const v = addVideo(id, { title: title || path.basename(input, ext), sourceName: path.basename(input), sourceSize: fs.statSync(input).size });
await queueEncode(id); // addVideo already queued it; this just waits
console.log(`Added "${v.title}". It now shows in the dashboard.`);
