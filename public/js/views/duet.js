/* Duet A/B: two models side by side with debate and judge. The Chat tab is your agent only. */
import * as chat from './chat.js';
export const render = (ctx) => chat.render(ctx, 'duet');
export const mount = (el, ctx) => chat.mount(el, ctx, 'duet');
