import { defineCloudflareConfig } from '@opennextjs/cloudflare';

// The app is entirely client-rendered against Supabase, so no incremental cache
// or queue is needed — the Worker just serves the Next.js routes and assets.
export default defineCloudflareConfig();
