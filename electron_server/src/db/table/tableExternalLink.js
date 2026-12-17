const knexUtil = require('../knexUtil');
const dbUtil = require('../dbUtil');
const Logger = require('../../utils/logger');

/**
 * 外链「链接存档」表：记录用户通过「添加网址」录入的每一条链接（可编辑/移除）。
 * 链接展开解析出的媒体项（external_media.link_id）归属该记录，移除链接时一并清理。
 */
class tableExternalLink {
  constructor() {
    this.tableName = 'external_link';
  }

  async createTable(connection = null) {
    let knex;
    if (connection) {
      knex = connection.knex;
    } else {
      knex = knexUtil.getInstance(dbUtil.DB_PATHS.VIDEO_DB);
    }
    const exists = await knex.schema.hasTable(this.tableName);
    if (!exists) {
      await knex.schema.createTable(this.tableName, table => {
        table.increments('id').primary();
        table.integer('uid').notNullable().defaultTo(0);
        table.string('zone', 32).defaultTo('');           // image | video | short | ''=自动
        table.string('name').nullable();
        table.string('url', 4000).notNullable();
        table.datetime('ctime');
        table.datetime('mtime');
      });
      Logger.info(`✅ Table ${this.tableName} created`);
    }
  }
}

module.exports = new tableExternalLink();
