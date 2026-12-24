import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { substitute } from '../shell';

const nasty = `/var/www/a b'; touch pwned; echo "$(id)\`id\`\\`;
const values = new Map([['remotePath', nasty], ['host', 'example.com']]);
// What the shell makes of the command: each argument on a line of its own.
const run = (command: string): string =>
  execFileSync('sh', ['-c', substitute(command, values)], { encoding: 'utf8' });

test('a placeholder stays one word of the command, bare or quoted', () => {
  assert.equal(run('printf "%s\\n" ${remotePath}'), `${nasty}\n`);
  assert.equal(run('printf "%s\\n" "${remotePath}"'), `${nasty}\n`);
  assert.equal(run(`printf "%s\\n" '\${remotePath}'`), `${nasty}\n`);
  assert.equal(run('printf "%s\\n" "${remotePath}/cache"'), `${nasty}/cache\n`);
});

test('substitute leaves unknown and escaped placeholders as they are', () => {
  assert.equal(substitute('echo ${other} \\${host} ${host}', values), "echo ${other} \\${host} 'example.com'");
});
