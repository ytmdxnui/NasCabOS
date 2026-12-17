const knexUtil = require('../knexUtil');
const dbUtil = require('../dbUtil');
const Logger = require('../../utils/logger');

/**
 * 外链"源"表：一个源 = 某个分区(image/video/short)下的一个命名 URL 集合。
 * 用户可以自己为每个区设置多个源，每个源含一组直链 URL。
 * 按用户隔离。
 */
class tableExternalSource {
  constructor() {
    this.tableName = 'external_source';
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
        table.integer('parent_id').defaultTo(0);                  // 0=源（标签加源）；>0=该源下的分类标签
        table.string('zone', 32).notNullable().defaultTo('video'); // image | video | short
        table.string('name').nullable();                          // 源名称 / 分类标签名称（= 下载标题文件夹名）
        table.text('urls').nullable();                            // JSON 数组：直链 URL 列表
        table.integer('enabled').defaultTo(1);
        table.integer('sort_order').defaultTo(0);
        // 最近一次同步（解析导入）结果：status 0=未同步 1=成功 2=失败/无新增
        table.integer('sync_status').defaultTo(0);
        table.string('sync_error', 1000).nullable();
        table.datetime('last_sync_at');
        // 随机翻页：page_max=已知/估计的最大页数（0=未探测）；page_certain=1 表示站点分页条明确给出了总页数
        table.integer('page_max').defaultTo(0);
        table.integer('page_certain').defaultTo(0);
        // 顺序翻页进度：下一个要抓取的页码（0=未开始，首次按 1 处理；到底后回到 1 循环）
        table.integer('page_next').defaultTo(0);
        // 缓存的分页 URL 模板（探测一次后复用，省去每次同步都抓首页探测的耗时）
        table.string('page_template', 500).defaultTo('');
        table.datetime('ctime');
        table.datetime('mtime');
      });
      Logger.info(`✅ Table ${this.tableName} created`);
    }
    await this.ensureColumns(knex);
    await this.createIndexes(knex);
  }

  async ensureColumns(knex) {
    const result = await knex.raw(`PRAGMA table_info(${this.tableName})`).catch(() => []);
    const rows = Array.isArray(result) ? result : result?.rows || [];
    const names = new Set((rows || []).map(r => (r && r.name ? String(r.name) : '')).filter(Boolean));
    const toAdd = [];
    if (!names.has('parent_id')) {
      toAdd.push({ name: 'parent_id', add: t => t.integer('parent_id').defaultTo(0) });
    }
    if (!names.has('sync_status')) {
      toAdd.push({ name: 'sync_status', add: t => t.integer('sync_status').defaultTo(0) });
    }
    if (!names.has('sync_error')) {
      toAdd.push({ name: 'sync_error', add: t => t.string('sync_error', 1000) });
    }
    if (!names.has('last_sync_at')) {
      toAdd.push({ name: 'last_sync_at', add: t => t.datetime('last_sync_at') });
    }
    if (!names.has('page_max')) {
      toAdd.push({ name: 'page_max', add: t => t.integer('page_max').defaultTo(0) });
    }
    if (!names.has('page_certain')) {
      toAdd.push({ name: 'page_certain', add: t => t.integer('page_certain').defaultTo(0) });
    }
    if (!names.has('page_next')) {
      toAdd.push({ name: 'page_next', add: t => t.integer('page_next').defaultTo(0) });
    }
    if (!names.has('page_template')) {
      toAdd.push({ name: 'page_template', add: t => t.string('page_template', 500).defaultTo('') });
    }
    if (toAdd.length > 0) {
      await knex.schema.alterTable(this.tableName, table => {
        for (const col of toAdd) col.add(table);
      });
      for (const col of toAdd) Logger.info(`✅ Added column ${col.name} to ${this.tableName}`);
    }
  }

  async createIndexes(connection = null) {
    let knex;
    if (connection && typeof connection.raw === 'function') {
      knex = connection; // 直接传入 knex 实例
    } else if (connection && connection.knex) {
      knex = connection.knex;
    } else {
      knex = knexUtil.getInstance(dbUtil.DB_PATHS.VIDEO_DB);
    }
    const raw = await knex.raw(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='${this.tableName}'`);
    const indexNames = Array.isArray(raw) ? raw.map(r => r.name) : (raw?.rows || []).map(r => r.name);
    const targets = [
      { name: 'idx_external_source_uid_zone', columns: ['uid', 'zone'], unique: false },
    ];
    for (const idx of targets) {
      if (!indexNames.includes(idx.name)) {
        await knex.schema.alterTable(this.tableName, table => {
          table.index(idx.columns, idx.name);
        });
        Logger.info(`✅ Created index ${idx.name} on ${this.tableName}`);
      }
    }
  }
}

module.exports = new tableExternalSource();
