/* ------------------------------------------------------------------ *
 * Public live chat room — opt-in addon, off by default.               *
 *                                                                    *
 * The room itself lives in /chat/live-chat.js (shared with            *
 * /chat/rust.html). It is only downloaded once the user enables this  *
 * addon in the Addon Manager; the connection opens with the panel.    *
 * ------------------------------------------------------------------ */

const PUBLIC_CHAT_ID = 'builtin:public-chat';
const SCRIPT_URL = '/chat/live-chat.js?v=2026.12.27-addon';

let scriptPromise = null;
let active = false;

function loadScript() {
    if (window.G4FPublicChat) return Promise.resolve();
    scriptPromise ||= new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = SCRIPT_URL;
        script.onload = resolve;
        script.onerror = () => {
            script.remove();
            scriptPromise = null; // allow a retry
            reject(new Error('Public live chat could not be loaded'));
        };
        document.head.append(script);
    });
    return scriptPromise;
}

async function load() {
    active = true;
    await loadScript();
    // Disabled again while the script was still downloading.
    if (active) window.G4FPublicChat.mount();
}

function unload() {
    active = false;
    window.G4FPublicChat?.unmount();
}

if (typeof window !== 'undefined' && window.ChatAddons) {
    window.ChatAddons.register({
        id: PUBLIC_CHAT_ID,
        name: 'Public live chat room',
        version: '1.0.0',
        description: 'Hidden until enabled: chat with other visitors in a public room. Messages and your nickname are visible to everyone in the room.',
        author: 'g4f',
        builtin: true,
        defaultEnabled: false,
        permissions: ['dom:write', 'net:fetch', 'storage:local'],
        load,
        unload,
    });
}

export default {};
