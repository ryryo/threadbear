import { Then, When } from '@cucumber/cucumber';
import type { ThreadbearWorld } from '../support/world.ts';

Then('the dock has no {string} panel', async function (this: ThreadbearWorld, panel: string) {
  await this.until(`the ${panel} panel absent from the dock`, (d) => d.dock?.split(/[^\w.-]+/).includes(panel) === false);
});

When('I dock the Terminal beside Highlights', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'dock-move', panel: 'terminal', beside: 'threadbear.highlights' });
});
