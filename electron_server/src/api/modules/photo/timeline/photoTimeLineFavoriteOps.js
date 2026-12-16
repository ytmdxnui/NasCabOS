function createFavoriteOps({ getKnex }) {
  async function batchFavorite(user, file_hashes, is_favorite) {
    const knex = getKnex();
    const uid = user.id;

    if (!file_hashes || file_hashes.length === 0) return;

    if (is_favorite) {
      // 收藏与不喜爱互斥
      await knex('photo_dislike').where({ uid }).whereIn('file_hash', file_hashes).del().catch(() => {});

      const existing = await knex('photo_favorite').where({ uid }).whereIn('file_hash', file_hashes).select('file_hash');

      const existingHashes = new Set(existing.map(e => e.file_hash));
      const toInsert = file_hashes.filter(h => !existingHashes.has(h)).map(h => ({ uid, file_hash: h }));

      if (toInsert.length > 0) {
        await knex('photo_favorite').insert(toInsert);
      }
      return;
    }

    await knex('photo_favorite').where({ uid }).whereIn('file_hash', file_hashes).del();
  }

  async function toggleFavorite(user, file_hash) {
    const knex = getKnex();
    const uid = user.id;
    const existing = await knex('photo_favorite').where({ uid: uid, file_hash }).first();

    if (existing) {
      await knex('photo_favorite').where({ id: existing.id }).del();
      return { is_favorite: false, is_disliked: false };
    }

    await knex('photo_dislike').where({ uid, file_hash }).del().catch(() => {});
    await knex('photo_favorite').insert({
      uid: uid,
      file_hash,
    });
    return { is_favorite: true, is_disliked: false };
  }

  async function toggleDislike(user, file_hash) {
    const knex = getKnex();
    const uid = user.id;
    const existing = await knex('photo_dislike').where({ uid, file_hash }).first().catch(() => null);

    if (existing) {
      await knex('photo_dislike').where({ id: existing.id }).del();
      return { is_favorite: false, is_disliked: false };
    }

    // 不喜爱与收藏互斥
    await knex('photo_favorite').where({ uid, file_hash }).del().catch(() => {});
    await knex('photo_dislike').insert({ uid, file_hash });
    return { is_favorite: false, is_disliked: true };
  }

  return {
    batchFavorite,
    toggleFavorite,
    toggleDislike,
  };
}

module.exports = { createFavoriteOps };
