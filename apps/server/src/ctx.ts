import type { Config } from './config';
import type { Db } from './db';
import type { Permissions } from './permissions';
import type { DocManager } from './sync/docs';
import type { Bus } from './sync/bus';

export interface Ctx {
  config: Config;
  db: Db;
  perms: Permissions;
  docs: DocManager;
  bus: Bus;
}
