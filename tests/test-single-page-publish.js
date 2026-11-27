const fs = require('fs');
const vm = require('vm');
const assert = require('assert/strict');

// 复用保存测试的真实后台环境，只截取夹具定义，避免启动其独立测试流程。
const source = fs.readFileSync(__dirname + '/test-save-verify.js', 'utf8');
const sandbox = {
    require, __dirname, console, setTimeout, clearTimeout, setInterval, clearInterval,
    URLSearchParams, AbortController, TextDecoder, process
};
vm.createContext(sandbox);
vm.runInContext(source.slice(0, source.indexOf('(async () => {')), sandbox);
const { backend } = vm.runInContext('({backend})', sandbox);

async function withTask(test) {
    const { env } = backend();
    try {
        await env.run('setPublishSettings({batchSize:1})');
        const result = await env.sendExternal({
            action: 'openBatchPublish', singlePage: true, rows: [2, 3],
            products: [{ row: 2 }, { row: 3 }]
        });
        assert(result.ok);
        await test(env);
    } finally {
        // 断言失败也释放后台巡检，避免失败测试伪装成超时。
        await env.run('stopPublishTick()');
    }
}

async function verifyCurrentProduct(env) {
    const task = env.store.polo_publish_task;
    const tab = env.tabs.find(tab => tab.id === task.currentTabId);
    tab.url = 'https://post.alibaba.com/product/publish.htm?itemId=' + task.currentRow;
    const sender = { tab: { ...tab }, url: tab.url, frameId: 0 };
    const reviewCycle = { cycleId: 'cycle-' + task.currentRow, attempt: 1 };
    assert((await env.sendInternal({
        action: 'savePublishProduct', row: task.currentRow, taskId: task.taskId,
        x: 10, y: 10, reviewCycle
    }, sender)).ok);
    assert((await env.sendInternal({
        action: 'finishPublishReview', row: task.currentRow, taskId: task.taskId,
        itemId: String(task.currentRow), ...reviewCycle
    }, sender)).ok);
    return {
        sender,
        message: { action: 'publishFilled', row: task.currentRow, taskId: task.taskId, reviewCycle }
    };
}

async function testContinuousCompletion(env) {
    env.tabs.push({ id: 9999, url: 'https://post.alibaba.com/product/publish.htm?itemId=unrelated' });
    const remove = env.ctx.chrome.tabs.remove;
    const create = env.ctx.chrome.tabs.create;
    let closedTabId = null;
    env.ctx.chrome.tabs.remove = async id => {
        await remove(id);
        closedTabId = id;
        // Chrome事件不等待监听器，模拟真实关页事件与队列锁竞争。
        for (const listener of env.L.onRemoved) listener(id);
    };
    env.ctx.chrome.tabs.create = async options => {
        assert.notEqual(closedTabId, null);
        assert(!env.tabs.some(tab => tab.id === closedTabId));
        return create(options);
    };
    const first = await verifyCurrentProduct(env);
    assert((await env.sendInternal(first.message, first.sender)).ok);
    assert.equal(env.store.polo_publish_task.currentRow, 3);
    assert.equal(env.store.polo_publish_task.state, 'running');
    assert.equal(env.store.polo_publish_task.filledCount, 1);
    assert.equal(env.tabs.length, 2);
    assert.equal((await env.sendInternal(first.message, first.sender)).ok, false);
    const second = await verifyCurrentProduct(env);
    assert((await env.sendInternal(second.message, second.sender)).done);
    assert.equal(env.store.polo_publish_task.state, 'done');
    assert.equal(env.tabs.length, 1);
    assert.equal(env.tabs[0].id, 9999);
}

async function testCloseRecovery(env, abandon = false) {
    const verified = await verifyCurrentProduct(env);
    const remove = env.ctx.chrome.tabs.remove;
    env.ctx.chrome.tabs.remove = async () => {}; // 请求结束，但浏览器实际没有关页。
    assert.equal((await env.sendInternal(verified.message, verified.sender)).ok, false);
    assert.equal(env.store.polo_publish_task.state, 'paused');
    assert.equal(env.store.polo_publish_task.currentRow, 2);
    assert.equal(env.store.polo_publish_task.filledCount, 0);
    assert(env.store.polo_publish_task.pendingClose);
    assert.equal(env.createdUrls.length, 1);
    env.ctx.chrome.tabs.remove = remove;
    if (abandon) {
        await remove(verified.sender.tab.id); // 用户关页并明确跳过，而非自动判成功。
        assert((await env.run('skipPublishRow()')).ok);
        assert.equal(env.store.polo_publish_task.skippedRows[0], 2);
    } else {
        assert((await env.run('resumePublishTask()')).ok);
    }
    assert.equal(env.store.polo_publish_task.currentRow, 3);
    assert.equal(env.createdUrls.length, 2);
    assert.equal(env.store.polo_publish_task.pendingClose, undefined);
}

async function testForeignEvidence(env) {
    const verified = await verifyCurrentProduct(env);
    Object.values(env.store.polo_publish_verified_saved)[0][2].taskId = 'old-task';
    assert.equal((await env.sendInternal({ ...verified.message, skipped: true }, verified.sender)).ok, false);
    assert.equal(env.createdUrls.length, 1);
    assert(env.tabs.some(tab => tab.id === verified.sender.tab.id));
}

async function testRetainedPage(env, kind) {
    const task = env.store.polo_publish_task;
    const tabId = task.currentTabId;
    if (kind === 'timeout') {
        task.currentStartedAt = Date.now() - task.rowTimeoutMs - 1000;
        await env.run('publishTickOnce()');
    } else if (kind === 'manual') {
        await env.run('pausePublishTaskManual()');
    } else {
        await env.sendInternal({
            action: 'publishFilled', row: 2, taskId: task.taskId, failed: kind === 'failed'
        }, { tab: { id: tabId }, frameId: 0 });
    }
    assert.equal(env.store.polo_publish_task.state, 'paused', kind);
    assert.equal(env.store.polo_publish_task.currentRow, 2);
    assert.equal(env.store.polo_publish_task.remaining[0], 2);
    assert(env.tabs.some(tab => tab.id === tabId));
    assert.equal((await env.run('skipPublishRow()')).ok, false);
    assert.equal((await env.run('retryPublishRow()')).ok, false);
    assert((await env.run('resumePublishTask()')).ok);
    if (kind === 'manual') {
        assert.equal(env.store.polo_publish_task.currentRow, 2, '普通手动暂停不当作失败');
        assert.equal(env.createdUrls.length, 1);
    } else {
        assert.equal(env.store.polo_publish_task.currentRow, 3);
        assert.equal(env.createdUrls.length, 2);
        assert.equal(env.store.polo_publish_task.filledCount, 0, '人工接管不能冒充自动通过');
        assert.equal(env.store.polo_publish_task.skippedRows[0], 2);
        assert(env.tabs.some(tab => tab.id === tabId), '人工处理的原页保留');
        const late = await env.sendInternal({ action: 'publishFilled', row: 2, taskId: task.taskId },
            { tab: { id: tabId }, frameId: 0 });
        assert.equal(late.ok, false);
        assert.equal(env.store.polo_publish_task.currentRow, 3, '旧页迟到消息不影响下一行');
    }

}

async function testLastFailure(env) {
    const task = env.store.polo_publish_task;
    task.remaining = [2];
    await env.run("pauseForRowFailureLocked('review_required', '质量检测失败')");
    assert((await env.run('resumePublishTask()')).ok);
    assert.equal(env.store.polo_publish_task.state, 'done');
    assert.equal(env.store.polo_publish_task.remaining.length, 0);
    assert.equal(env.createdUrls.length, 1);
    assert.equal(env.store.polo_publish_task.filledCount, 0);
}

async function testLegacyFailure(env) {
    env.store.polo_publish_task.singlePage = false;
    await env.run("pauseForRowFailureLocked('review_required', '保存未确认')");
    assert((await env.run('resumePublishTask()')).ok);
    assert.equal(env.store.polo_publish_task.currentRow, 3, '旧任务失败继续也不重开第2行');
    assert.equal(env.createdUrls.length, 2);
}

async function testContinueGuards(env) {
    await env.run("pauseForRowFailureLocked('review_required', '质量检测失败')");
    await env.run("CURRENT_FILENAME = 'other-file'");
    assert.equal((await env.run('resumePublishTask()')).ok, false);
    assert.equal(env.store.polo_publish_task.remaining[0], 2, '文件不匹配不得消耗失败行');
    await env.run("CURRENT_FILENAME = ''");
    env.store.polo_publish_task.remaining = [3, 2];
    assert.equal((await env.run('resumePublishTask()')).ok, false);
    assert.equal(env.store.polo_publish_task.currentRow, 2, '队首不匹配不得丢行');
    assert.equal(env.createdUrls.length, 1);
}

async function testTabBoundaries() {
    const context = { URL, setTimeout, clearTimeout, setInterval, clearInterval };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(__dirname + '/../chrome_extension/upload/single-page.js', 'utf8'), context);
    const { closeVerified, hasOpenTab } = context.PoloSinglePage;
    const record = { verified: true, reviewPassed: true, itemId: '2' };
    assert.equal((await closeVerified({ query: async () => [{ id: 1, url: 'https://example.com/' }] }, 1, record)).ok, false);
    assert.equal((await closeVerified({ query: async () => [] }, 1, record)).ok, true);
    const unavailableTabs = { query: async () => { throw Error('offline'); } };
    assert.equal((await closeVerified(unavailableTabs, 1, record)).ok, false);
    await assert.rejects(hasOpenTab(unavailableTabs, 1), /offline/);

    const tab = { id: 1, url: 'https://post.alibaba.com/product/publish.htm?itemId=2' };
    let open = true, listen, accepted = 0, detached = false;
    const debuggerApi = {
        attach: async () => {}, detach: async () => { detached = true; },
        onEvent: { addListener: fn => { listen = fn; }, removeListener: () => { listen = null; } },
        async sendCommand(target, method, args) {
            if (method === 'Page.close') {
                const event = 'Page.javascriptDialogOpening';
                listen({ tabId: 9 }, event, { type: 'beforeunload', url: tab.url });
                listen(target, event, { type: 'confirm', url: tab.url });
                listen(target, event, { type: 'beforeunload', url: tab.url + '0' });
                listen(target, event, { type: 'beforeunload', url: tab.url });
            }
            if (method === 'Page.handleJavaScriptDialog') {
                assert.equal(args.accept, true);
                accepted++;
                open = false;
            }
        }
    };
    const tabs = { query: async () => open ? [tab] : [], get: async () => tab };
    assert.equal((await closeVerified(tabs, tab.id, record, debuggerApi)).ok, true);
    assert.equal(accepted, 1);
    assert(detached && !listen, '关闭后释放监听和调试连接');
}

(async () => {
    await withTask(testContinuousCompletion);
    await withTask(env => testCloseRecovery(env));
    await withTask(env => testCloseRecovery(env, true));
    await withTask(testForeignEvidence);
    await withTask(testLastFailure);
    await withTask(testLegacyFailure);
    await withTask(testContinueGuards);
    for (const kind of ['failed', 'unverified', 'timeout', 'manual']) {
        await withTask(env => testRetainedPage(env, kind));
    }
    await testTabBoundaries();
    assert(fs.readFileSync(__dirname + '/../发品助手.html', 'utf8').includes('singlePage: true'));
    console.log('PASS single-page publishing: continuous completion, race safety, durable close recovery, abandoned close cleanup, retained failures and tab boundaries');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
