// The small DOM of the page tests (helpers/mini-dom.js) must not let a test do what a browser would not (plan K4, final review W2).
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as React from 'react';
import { mount } from './helpers/mini-dom.js';

const h = React.createElement;
let page;
afterEach(async () => { await page.unmount(); });

describe('choose', () => {
  it('picks an option there is, by its value or its text, and throws for one that is not there or is disabled', async () => {
    const onChange = vi.fn(e => e.target.value);
    page = await mount(h('select', { 'aria-label': 'Party', value: 'a', onChange }, h('option', { value: 'a' }, 'one'), h('option', null, 'two'), h('option', { value: '' }, 'none'), h('option', { value: 'c', disabled: true }, 'three')));
    for (const value of ['a', 'two', '']) await page.choose('Party', value);
    for (const value of ['one', 'b', 'c', undefined]) await expect((async () => page.choose('Party', value))()).rejects.toThrow('no option');
    expect(onChange.mock.results.map(r => r.value)).toEqual(['a', 'two', '']);
  });
  it('is for a select only', async () => {
    page = await mount(h('input', { 'aria-label': 'Name', value: '', onChange: () => {} })); await expect((async () => page.choose('Name', 'x'))()).rejects.toThrow('no option');
  });
});

it('focus() does nothing on a disabled control, as in a browser', async () => {
  page = await mount(h('div', null, h('button', { type: 'button' }, 'on'), h('button', { type: 'button', disabled: true }, 'off')));
  page.button('on').focus(); expect(document.activeElement).toBe(page.button('on'));
  page.button('off').focus(); expect(document.activeElement).toBe(page.button('on'));
});
