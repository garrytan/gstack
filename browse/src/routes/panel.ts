/** How the side panel in a person's own Chrome gets the daemon's token: with the key from panel-key.ts, which only that person has. */

import { json, jsonError, type RouteEntry } from './table';
import { allowedExtensionOrigin } from '../extension-id';
import { answerPanel } from '../panel-key';

export const panelRoutes: RouteEntry[] = [
  {
    method: 'POST', path: '/panel-connect', auth: 'handler', surfaces: ['local'],
    handlerAuth: "the extension's Origin, which no page can send, and an HMAC with the panel key over this port and both nonces (403 Forbidden)",
    handler: async (req, _r, ctx) => {
      if (req.headers.get('origin') !== allowedExtensionOrigin()) return jsonError(403, 'Forbidden');
      const answer = answerPanel(await req.json().catch(() => null), ctx.browsePort, ctx.bootstrapRootToken);
      if (!answer) return jsonError(403, 'Forbidden');
      if ('token' in answer) ctx.rememberPanelPort();
      return json(answer);
    },
  },
];
