// Receives push messages from the server and shows them as notifications,
// even when the dashboard tab is closed.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  if (!event.data) return;
  let payload;
  try {
    payload = event.data.json();
  } catch {
    payload = { title: "Signal Watch", body: event.data.text() };
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || "Signal Watch", {
      body: payload.body || "",
      tag: payload.tag, // a unique tag per alert, so alerts never replace each other
      data: payload.data || {},
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (new URL(client.url).origin === self.location.origin && "focus" in client) return client.focus();
      }
      return self.clients.openWindow("/");
    }),
  );
});
