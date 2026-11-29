const dbUtil = require('../dbUtil');
const knexUtil = require('../knexUtil');
const Logger = require('../../utils/logger');

class tableVideoPlayStat {
  constructor() {
    this.tableName = 'video_play_stat';
  }

  async createTable(connection = null) {
    const knex = connection && connection.knex ? connection.knex : knexUtil.getInstance(dbUtil.DB_PATHS.VIDEO_DB);
    const exists = await knex.schema.hasTable(this.tableName);
    if (!exists) {
      await knex.schema.createTable(this.tableName, table => {
        table.increments('id').primary();
        table.integer('uid').notNullable();
        table.integer('index_id').notNullable();
        table.integer('play_count').notNullable().defaultTo(0);
        table.timestamp('last_play_at').nullable();
        table.timestamp('create_time').defaultTo(knex.fn.now());
      });
      Logger.info(`✅ video_play_stat table created`);
    }
  }

  async createIndexes(connection = null) {
    const knex = connection && connection.knex ? connection.knex : knexUtil.getInstance(dbUtil.DB_PATHS.VIDEO_DB);

    const idxUnique = 'idx_video_play_stat_uid_index_unique';
    const existingUnique = await knex.raw("SELECT name FROM sqlite_master WHERE type='index' AND name=?", [idxUnique]);
    const uniqueExists = Array.isArray(existingUnique) ? existingUnique.length > 0 : (existingUnique?.rows || []).length > 0;
    if (!uniqueExists) {
      await knex.schema.alterTable(this.tableName, table => {
        table.unique(['uid', 'index_id'], idxUnique);
      });
      Logger.info(`✅ video_play_stat unique index created`);
    }

    const idxUid = 'idx_video_play_stat_uid';
    const existingUid = await knex.raw("SELECT name FROM sqlite_master WHERE type='index' AND name=?", [idxUid]);
    const uidExists = Array.isArray(existingUid) ? existingUid.length > 0 : (existingUid?.rows || []).length > 0;
    if (!uidExists) {
      await knex.schema.alterTable(this.tableName, table => {
        table.index(['uid'], idxUid);
      });
      Logger.info(`✅ video_play_stat index (uid) created`);
    }

    const idxIndexId = 'idx_video_play_stat_index_id';
    const existingIndexId = await knex.raw("SELECT name FROM sqlite_master WHERE type='index' AND name=?", [idxIndexId]);
    const indexIdExists = Array.isArray(existingIndexId) ? existingIndexId.length > 0 : (existingIndexId?.rows || []).length > 0;
    if (!indexIdExists) {
      await knex.schema.alterTable(this.tableName, table => {
        table.index(['index_id'], idxIndexId);
      });
      Logger.info(`✅ video_play_stat index (index_id) created`);
    }
  }
}

module.exports = new tableVideoPlayStat();
