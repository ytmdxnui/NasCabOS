const knexUtil = require('../knexUtil');
const dbUtil = require('../dbUtil');
const Logger = require('../../utils/logger');

/**
 * 外链媒体项索引表（自有/公开直链，按用户隔离）。
 * 每个用户可添加多条外链，入库时尽力探测媒体类型/时长/宽高，
 * 供随机刷按横竖屏筛选与播放器预取使用。
 */
class tableExternalMedia {
  constructor() {
    this.tableName = 'external_media';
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
        table.string('url', 4000).notNullable();
        table.string('name').nullable();
        table.string('media_type').nullable();      // video | image | hls | unknown
        table.integer('duration').defaultTo(0);
        table.integer('width').defaultTo(0);
        table.integer('height').defaultTo(0);
        table.integer('file_size').defaultTo(0);
        table.string('cover_url', 4000).nullable();
        table.integer('is_favorite').defaultTo(0);
        table.integer('is_disliked').defaultTo(0);
        table.integer('play_count').defaultTo(0);
        table.integer('probe_status').defaultTo(0);  // 0 未探测 1 成功 2 失败
        table.string('probe_error').nullable();
        // 阶段2：分区 / 源 / 标题 / 下载
        table.string('zone', 32).defaultTo('video');       // image | video | short
        table.integer('source_id').defaultTo(0);           // 归属 external_source.id，0=散装入库
        table.integer('link_id').defaultTo(0);             // 归属 external_link.id（添加网址存档），0=无
        table.string('origin_url', 4000).nullable();       // 展开来源的原始链接（用于移除此链接时只清理它解析出的条目）
        table.string('title').nullable();                  // 标题（= 下载标题文件夹名），默认取 name
        table.integer('download_status').defaultTo(0);     // 0 未下载 1 下载中 2 完成 3 失败
        table.string('local_path', 2000).nullable();       // 下载到 NAS 后的本地路径
        // 网页解析：media_type=page 时存解析出的图片链接 JSON 与数量
        table.text('images_json').nullable();
        table.integer('image_count').defaultTo(0);
        // 网页解析出的可播放直链（视频/短视频页面：url=网页地址, play_url=真正播放地址）
        table.string('play_url', 4000).nullable();
        // 网页图集解析进度：0 未解析 1 解析中 2 完成 3 失败（分页渐进解析结果写入 images_json）
        table.integer('image_parse_status').defaultTo(0);
        table.string('image_parse_error').nullable();
        table.integer('image_parse_ts').defaultTo(0);
        // 磁力：media_type='magnet' 时存真实 magnet 链接与 infohash（播放/下载走边下边播）
        table.string('magnet_url', 4000).nullable();
        table.string('infohash', 80).nullable();
        // 磁力条目的详情页地址（点开可见站点图集），用于「详情」按钮拉取图片
        table.string('detail_url', 4000).nullable();
        table.datetime('ctime');
        table.datetime('mtime');
      });
      Logger.info(`✅ Table ${this.tableName} created`);
    }
    await this.ensureColumns(knex);
  }

  async ensureColumns(knex) {
    const result = await knex.raw(`PRAGMA table_info(${this.tableName})`).catch(() => []);
    const rows = Array.isArray(result) ? result : result?.rows || [];
    const names = new Set((rows || []).map(r => (r && r.name ? String(r.name) : '')).filter(Boolean));
    const toAdd = [];
    if (!names.has('cover_url')) {
      toAdd.push({ name: 'cover_url', add: t => t.string('cover_url', 4000) });
    }
    if (!names.has('play_count')) {
      toAdd.push({ name: 'play_count', add: t => t.integer('play_count').defaultTo(0) });
    }
    if (!names.has('zone')) {
      toAdd.push({ name: 'zone', add: t => t.string('zone', 32).defaultTo('video') });
    }
    if (!names.has('source_id')) {
      toAdd.push({ name: 'source_id', add: t => t.integer('source_id').defaultTo(0) });
    }
    if (!names.has('link_id')) {
      toAdd.push({ name: 'link_id', add: t => t.integer('link_id').defaultTo(0) });
    }
    if (!names.has('title')) {
      toAdd.push({ name: 'title', add: t => t.string('title') });
    }
    if (!names.has('download_status')) {
      toAdd.push({ name: 'download_status', add: t => t.integer('download_status').defaultTo(0) });
    }
    if (!names.has('local_path')) {
      toAdd.push({ name: 'local_path', add: t => t.string('local_path', 2000) });
    }
    if (!names.has('images_json')) {
      toAdd.push({ name: 'images_json', add: t => t.text('images_json') });
    }
    if (!names.has('image_count')) {
      toAdd.push({ name: 'image_count', add: t => t.integer('image_count').defaultTo(0) });
    }
    if (!names.has('origin_url')) {
      toAdd.push({ name: 'origin_url', add: t => t.string('origin_url', 4000) });
    }
    if (!names.has('play_url')) {
      toAdd.push({ name: 'play_url', add: t => t.string('play_url', 4000) });
    }
    if (!names.has('image_parse_status')) {
      toAdd.push({ name: 'image_parse_status', add: t => t.integer('image_parse_status').defaultTo(0) });
    }
    if (!names.has('image_parse_error')) {
      toAdd.push({ name: 'image_parse_error', add: t => t.string('image_parse_error') });
    }
    if (!names.has('image_parse_ts')) {
      toAdd.push({ name: 'image_parse_ts', add: t => t.integer('image_parse_ts').defaultTo(0) });
    }
    if (!names.has('magnet_url')) {
      toAdd.push({ name: 'magnet_url', add: t => t.string('magnet_url', 4000) });
    }
    if (!names.has('infohash')) {
      toAdd.push({ name: 'infohash', add: t => t.string('infohash', 80) });
    }
    if (!names.has('detail_url')) {
      toAdd.push({ name: 'detail_url', add: t => t.string('detail_url', 4000) });
    }
    if (!names.has('file_size')) {
      toAdd.push({ name: 'file_size', add: t => t.integer('file_size').defaultTo(0) });
    }
    if (!names.has('torrent_url')) {
      toAdd.push({ name: 'torrent_url', add: t => t.string('torrent_url', 4000) });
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
    if (connection) {
      knex = connection.knex;
    } else {
      knex = knexUtil.getInstance(dbUtil.DB_PATHS.VIDEO_DB);
    }
    const raw = await knex.raw(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='${this.tableName}'`);
    const indexNames = Array.isArray(raw) ? raw.map(r => r.name) : (raw?.rows || []).map(r => r.name);
    const targets = [
      { name: 'idx_external_media_uid_url', columns: ['uid', 'url'], unique: true },
      { name: 'idx_external_media_uid', columns: ['uid'], unique: false },
    ];
    for (const idx of targets) {
      if (!indexNames.includes(idx.name)) {
        await knex.schema.alterTable(this.tableName, table => {
          if (idx.unique) table.unique(idx.columns, idx.name);
          else table.index(idx.columns, idx.name);
        });
        Logger.info(`✅ Created index ${idx.name} on ${this.tableName}`);
      }
    }
  }
}

module.exports = new tableExternalMedia();
