/**
 * Wrapper Service Worker that bypasses Angular's NGSW for Firebase API hosts
 * (especially Firestore's real-time `Listen/channel` long-polling streams)
 * while delegating all application caching and PWA updates to `ngsw-worker.js`.
 */
const BYPASSED_ORIGINS = [
    'https://firestore.googleapis.com/',
    'https://identitytoolkit.googleapis.com/',
    'https://securetoken.googleapis.com/',
];

self.addEventListener('fetch', (event) => {
    const url = event.request.url;
    if (BYPASSED_ORIGINS.some((origin) => url.startsWith(origin))) {
        event.stopImmediatePropagation();
    }
});

importScripts('./ngsw-worker.js');
