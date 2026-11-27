/* 只关闭当前任务已经保存复查通过的商品页，关闭失败不得继续开页。 */
(() => {
    function isReviewComplete(record) {
        return record?.verified === true && record.reviewPassed === true
            && record.reviewPending !== true && !!record.itemId;
    }

    // 历史商品的通过记录不能授权本任务关页；恢复也必须使用原保存轮次。
    function matchesReview(record, taskId, cycle) {
        return isReviewComplete(record) && record.taskId === taskId && !!cycle?.cycleId
            && record.reviewCycleId === cycle.cycleId && record.reviewAttempt === cycle.attempt;
    }

    async function hasOpenTab(tabs, tabId) {
        if (tabId === null || tabId === undefined) return false;
        // 查询失败向上传递，调用方不得把“无法查询”当成“已经关闭”。
        return (await tabs.query({})).some(tab => tab.id === tabId);
    }

    async function requestClose(tabs, debuggerApi, tab) {
        if (!debuggerApi?.onEvent) {
            await tabs.remove(tab.id);
            return;
        }
        const target = { tabId: tab.id };
        await debuggerApi.attach(target, '1.3');
        let closing = false, timer;
        const onDialog = (source, method, details) => {
            // 只确认本次自动关闭产生的、同一草稿页面的离开提示。
            if (!closing || source.tabId !== tab.id || method !== 'Page.javascriptDialogOpening'
                || details.type !== 'beforeunload' || details.url !== tab.url) return;
            debuggerApi.sendCommand(target, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        };
        debuggerApi.onEvent.addListener(onDialog);
        try {
            await debuggerApi.sendCommand(target, 'Page.enable');
            const current = await tabs.get(tab.id);
            if (current.url !== tab.url || current.pendingUrl) throw Error('关页前商品地址已变化');
            closing = true;
            // Page.close 会触发 beforeunload。等待标签实际消失，而不是等待弹窗无限阻塞队列。
            const removed = new Promise(resolve => {
                timer = setInterval(async () => {
                    try { if (!await hasOpenTab(tabs, tab.id)) resolve(); } catch (_) {}
                }, 200);
            });
            let deadline;
            try {
                await Promise.race([
                    Promise.all([debuggerApi.sendCommand(target, 'Page.close').catch(() => {}), removed]),
                    new Promise(resolve => { deadline = setTimeout(resolve, 5000); })
                ]);
            } finally { clearTimeout(deadline); }
        } finally {
            closing = false;
            clearInterval(timer);
            debuggerApi.onEvent.removeListener(onDialog);
            await debuggerApi.detach(target).catch(() => {});
        }
    }

    // 调用方负责持久化 pendingClose 并持有队列锁；此函数只操作标签，不推进队列。
    async function closeVerified(tabs, tabId, record, debuggerApi) {
        if (!isReviewComplete(record)) {
            return { ok: false, error: '缺少保存及最终复查证据，保留当前页' };
        }
        try {
            const before = await tabs.query({});
            const tab = before.find(x => x.id === tabId);
            // 后台可能在关页后、记账前重启，此时允许幂等完成原事务。
            if (!tab) return { ok: true, alreadyClosed: true };
            const url = new URL(tab.url);
            if (url.hostname !== 'post.alibaba.com' || !url.pathname.startsWith('/product/publish')
                || url.searchParams.get('itemId') !== record.itemId) {
                return { ok: false, error: '当前标签地址与已保存商品不符，不关闭' };
            }
            try { await requestClose(tabs, debuggerApi, tab); }
            catch (error) {
                if (await hasOpenTab(tabs, tabId)) return { ok: false, error: '自动关页失败：' + error.message };
            }
            if (await hasOpenTab(tabs, tabId)) {
                return { ok: false, error: '商品页未能关闭，不打开下一件' };
            }
            return { ok: true };
        } catch (e) { return { ok: false, error: '无法确认关页结果：' + e.message }; }
    }
    globalThis.PoloSinglePage = { matchesReview, hasOpenTab, closeVerified };
})();
