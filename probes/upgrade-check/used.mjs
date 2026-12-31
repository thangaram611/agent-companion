// What the OpenCode adapter reads. Guards in surface.test.mjs pair the operations with
// every _request call and the events with every name and family the adapter matches.
export const usedOperations = [
  'GET /api/info', 'GET /api/model/default', 'GET /api/model', 'POST /api/session',
  'GET /api/session/{sessionID}', 'POST /api/session/{sessionID}/model',
  'GET /api/event', 'POST /api/session/{sessionID}/prompt', 'GET /api/shell/{id}',
  'GET /api/session/{sessionID}/message', 'POST /api/session/{sessionID}/interrupt',
  'POST /api/experimental/job/{id}/cancel',
];
export const usedEvents = /^session\.(tool\.|execution\.|inbox\.(delivered|enqueued)$|step\.(started|ended|failed)$|shell\.(started|ended)$|retry\.scheduled$|(text|reasoning)\.(delta|ended)$|idle$)/;
