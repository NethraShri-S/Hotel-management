function normalizeWords(value) {
  return new Set(
    String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((word) => word && !['room', 'the', 'with', 'and'].includes(word))
  );
}

function nameSimilarity(left, right) {
  const a = normalizeWords(left);
  const b = normalizeWords(right);
  if (a.size === 0 || b.size === 0) return 0;
  const intersection = [...a].filter((word) => b.has(word)).length;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 0 : intersection / union;
}

function capacitySimilarity(room, candidate) {
  const fields = ['max_guests', 'max_adults', 'max_children', 'max_infants'];
  const known = fields.filter((field) => room[field] != null && candidate[field] != null);
  if (known.length === 0) return null;
  const equal = known.filter((field) => Number(room[field]) === Number(candidate[field])).length;
  return equal / known.length;
}

function suggestMapping(room, canonicalRooms) {
  const suggestions = canonicalRooms
    .filter((candidate) => Number(candidate.property_id) === Number(room.property_id))
    .map((candidate) => {
      const nameScore = nameSimilarity(room.room_name, candidate.internal_room_name);
      const capacityScore = capacitySimilarity(room, candidate);
      const confidence = capacityScore == null
        ? nameScore
        : (0.65 * nameScore) + (0.35 * capacityScore);

      return {
        canonicalRoomId: candidate.canonical_room_id,
        internalRoomName: candidate.internal_room_name,
        nameSimilarity: Number(nameScore.toFixed(3)),
        capacitySimilarity: capacityScore == null ? null : Number(capacityScore.toFixed(3)),
        confidence: Number(confidence.toFixed(3)),
      };
    })
    .sort((a, b) => b.confidence - a.confidence);

  return suggestions[0] || null;
}

module.exports = { capacitySimilarity, nameSimilarity, suggestMapping };
