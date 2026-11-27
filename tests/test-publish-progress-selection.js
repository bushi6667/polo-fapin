const fs = require('fs');
const vm = require('vm');
const assert = require('assert/strict');

function element() {
    const classes = new Set(), children = [], slots = new Map();
    return {
        style: {}, dataset: {}, children, textContent: '',
        classList: { add: name => classes.add(name), remove: name => classes.delete(name),
            contains: name => classes.has(name), toggle: () => {} },
        append: (...items) => children.push(...items), prepend: () => {},
        setAttribute: () => {}, contains: () => false, replaceChildren: () => {},
        querySelector(selector) {
            if (!slots.has(selector)) {
                const child = element();
                if (selector === '.progress-text') child.children.push(element(), element());
                slots.set(selector, child);
            }
            return slots.get(selector);
        }
    };
}

// 执行真实进度组件，验证定时重绘在换文件后也不会重新显示旧任务。
const nodes = new Map();
const host = element();
let tick;
const progress = {
    window: {}, currentFileKey: () => progress.fileKey, fileKey: 'A',
    lastPublishState: { fileKey: 'A', state: 'running', filledCount: 1, total: 2 },
    document: {
        head: element(), addEventListener() {},
        querySelector: () => host,
        createElement: () => {
            const node = element();
            Object.defineProperty(node, 'id', { set(id) { nodes.set(id, node); } });
            return node;
        },
        getElementById: id => ({ textContent: id })
    },
    setInterval: fn => { tick = fn; }
};
vm.createContext(progress);
vm.runInContext(fs.readFileSync('unified-task-progress.js', 'utf8'), progress);
const panel = nodes.get('publishTaskProgress');
assert.equal(panel.style.display, 'block');
progress.lastPublishState.state = 'done'; tick();
assert.equal(panel.style.display, 'none', '完成后收起');
progress.lastPublishState.state = 'paused'; tick();
assert.equal(panel.style.display, 'block', '暂停仍可继续');
progress.fileKey = 'B'; tick();
assert.equal(panel.style.display, 'none', '换Excel隐藏A任务');
progress.lastPublishState = { fileKey: 'B', state: 'running', total: 1 }; tick();
assert.equal(panel.style.display, 'block', 'B独立显示');
progress.window.UnifiedPublishProgress({ fileKey: 'B', phase: 'uploading', done: 1, total: 6 });
progress.fileKey = 'C'; tick();
assert.equal(panel.style.display, 'none', '上传图片进度也不能跨文件残留');

// 执行真实选择逻辑，过滤仅作用于当次选择，不限制后续重新勾选。
const html = fs.readFileSync('发品助手.html', 'utf8');
assert(!html.includes('batchPublishPages'), '助手不显示虚假的页数上限');
const selection = {
    products: [{ row: 1 }, { row: 2 }, { row: 3 }], showToast() {},
    document: { getElementById: () => element(), querySelector: () => element(), querySelectorAll: () => [] }
};
vm.createContext(selection);
vm.runInContext(html.slice(html.indexOf('let selectedRows ='), html.indexOf('function batchPublish()')), selection);
vm.runInContext('uploadedRows = {1:{},2:{}}; selectedRows = new Set([1,2,3]); toggleSkipUploaded()', selection);
assert.deepEqual(Array.from(vm.runInContext('Array.from(selectedRows)', selection)), [3]);
vm.runInContext('toggleSelectRow(1)', selection);
assert.equal(vm.runInContext('selectedRows.has(1)', selection), true, '过滤后可重新选择已保存行');
vm.runInContext('toggleSelectAll()', selection);
assert.equal(vm.runInContext('selectedRows.size', selection), 3, '全选不受上次过滤影响');
vm.runInContext('toggleSkipUploaded(); toggleSkipUploaded()', selection);
assert.deepEqual(Array.from(vm.runInContext('Array.from(selectedRows)', selection)), [3]);
console.log('PASS publish progress completion/file isolation and one-shot saved selection filtering');
