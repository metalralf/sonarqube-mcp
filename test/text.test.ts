import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { htmlToText } from '../src/tools/common.ts';
import { bearerToken, requestPath, stripTags, trimLineEnds, trimTrailingSlashes } from '../src/text.ts';

describe('linear-time text helpers', () => {
  it('trim trailing slashes', () => {
    assert.equal(trimTrailingSlashes('http://s///'), 'http://s');
    assert.equal(trimTrailingSlashes('http://s'), 'http://s');
    assert.equal(trimTrailingSlashes('///'), '');
  });

  it('strip tags, leaving unterminated "<" as text', () => {
    assert.equal(stripTags('<span class="k">if</span> (a < b) {'), 'if (a < b) {');
    assert.equal(stripTags('a <b>bold</b> c'), 'a bold c');
  });

  it('trim line ends', () => assert.equal(trimLineEnds('a  \nb\t\n c '), 'a\nb\n c'));

  it('parse bearer tokens', () => {
    assert.equal(bearerToken('Bearer abc'), 'abc');
    assert.equal(bearerToken('bearer   abc  '), 'abc');
    assert.equal(bearerToken('Bearerabc'), undefined);
    assert.equal(bearerToken('Basic abc'), undefined);
    assert.equal(bearerToken('Bearer '), undefined);
    assert.equal(bearerToken(undefined), undefined);
  });

  it('extract request paths', () => {
    assert.equal(requestPath('/mcp?x=1'), '/mcp');
    assert.equal(requestPath('/healthz#a'), '/healthz');
    assert.equal(requestPath(undefined), '/');
  });

  it('stay fast on adversarial input', () => {
    const evil = `<${'a'.repeat(200_000)}`;
    const started = Date.now();
    stripTags(evil);
    htmlToText(`${' '.repeat(100_000)}x\n`.repeat(5));
    trimTrailingSlashes(`${'/'.repeat(200_000)}x`);
    assert.ok(Date.now() - started < 500);
  });

  it('keep rule descriptions readable', () => {
    assert.equal(htmlToText('<h2 id="x">Why</h2><p>A&nbsp;<code>x</code></p>\n\n\n<ul><li class="y">one</li></ul>'), '## Why\nA x\n\n- one');
  });
});
