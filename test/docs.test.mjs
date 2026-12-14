import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MATRIX_TOPICS,
  getCrossProviderMatrix,
  listDocs,
  loadReferenceDocs,
  readDoc,
  searchDocs,
} from '../lib/docs.mjs';

test('all bundled reference docs parse cleanly with complete metadata across all 3 providers', () => {
  const docs = loadReferenceDocs();
  assert.equal(docs.length, 17);

  const providers = new Set(docs.map((d) => d.provider));
  assert.deepEqual([...providers].sort(), ['antigravity', 'claude', 'codex', 'cross-provider']);

  for (const doc of docs) {
    assert.deepEqual(doc.parseErrors, [], `Parse errors in ${doc.relPath}`);
    assert.ok(doc.title.length > 0, `Missing title in ${doc.relPath}`);
    assert.ok(doc.summary.length > 0, `Missing summary in ${doc.relPath}`);
    assert.ok(doc.tags.length > 0, `Missing tags in ${doc.relPath}`);
    assert.ok(doc.verified.length > 0, `Missing verified date in ${doc.relPath}`);
    assert.ok(doc.sources.length > 0, `Missing official sources in ${doc.relPath}`);
    assert.ok(doc.body.length > 100, `Unexpectedly short body in ${doc.relPath}`);
  }
});

test('listDocs, readDoc, searchDocs, and getCrossProviderMatrix resolve accurately', () => {
  assert.equal(listDocs({ provider: 'claude' }).length, 6);
  assert.equal(searchDocs('WorktreeCreate')[0]?.uri, 'rulebook://docs/claude/worktrees');
  assert.equal(listDocs({ provider: 'codex' }).length, 5);
  assert.equal(listDocs({ provider: 'antigravity' }).length, 5);

  const execDoc = readDoc({ provider: 'codex', topic: 'execpolicy-rules' });
  assert.ok(execDoc);
  assert.equal(execDoc.uri, 'rulebook://docs/codex/execpolicy-rules');

  const hits = searchDocs('execpolicy starlark', { provider: 'codex' });
  assert.ok(hits.length > 0);
  assert.equal(hits[0].uri, 'rulebook://docs/codex/execpolicy-rules');

  const braceHits = searchDocs('brace expansion 1000', { provider: 'claude' });
  assert.ok(braceHits.length > 0);
  assert.equal(braceHits[0].uri, 'rulebook://docs/claude/modular-rules');

  for (const topic of MATRIX_TOPICS) {
    const m = getCrossProviderMatrix(topic);
    assert.ok(m, `Missing matrix topic ${topic}`);
    for (const provider of ['claude', 'codex', 'antigravity']) {
      assert.ok(m.providers[provider], `Missing ${provider} in matrix ${topic}`);
      for (const uri of m.providers[provider].docs) {
        assert.ok(readDoc({ uri }), `Matrix ${topic}/${provider} references unknown doc ${uri}`);
      }
    }
  }
});
