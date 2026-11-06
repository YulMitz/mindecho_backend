<template>
    <AppLayout>
        <header class="page-heading">
            <div>
                <p class="eyebrow">看見訊號，及時陪伴</p>
                <h1>關懷提醒</h1>
                <p class="muted">集中查看需要留意的變化，連結後續關懷。</p>
            </div>
            <span class="badge amber">通知尚未啟用</span>
        </header>
        <div class="notice warm">
            <strong>目前不會自動判定或發送通知</strong>
            <p>
                分數門檻、關注字詞與通知管道尚待機構確認。這裡先呈現流程與介面；「尚未啟用」不代表學生沒有警訊。
            </p>
        </div>
        <section class="panel">
            <div class="section-heading">
                <h2>啟用前需要確認</h2>
                <HelpTip
                    label="關懷規則"
                    text="自評、量表與文字訊號需分開定義規則。關注字詞應由專業人員依上下文覆核，不宜單憑關鍵字作臨床判斷。"
                />
            </div>
            <div class="rule-list">
                <div>
                    <span class="step-number">01</span>
                    <div>
                        <h3>分數與變化條件</h3>
                        <p>確認每份量表的版本、計分方向、門檻與觀察期間。</p>
                    </div>
                    <span class="badge neutral">待確認</span>
                </div>
                <div>
                    <span class="step-number">02</span>
                    <div>
                        <h3>文字關注條件</h3>
                        <p>確認特殊字詞、上下文覆核與重複提醒處理方式。</p>
                    </div>
                    <span class="badge neutral">待確認</span>
                </div>
                <div>
                    <span class="step-number">03</span>
                    <div>
                        <h3>通知對象與管道</h3>
                        <p>
                            確認學生提醒文案、負責教師、主動通知管道與後續追蹤方式。
                        </p>
                    </div>
                    <span class="badge neutral">待確認</span>
                </div>
            </div>
        </section>
        <section class="panel">
            <div class="section-heading">
                <div>
                    <h2>預覽提醒流程</h2>
                    <p class="muted">
                        使用虛構情境查看介面，不會讀取學生內容或發送訊息。
                    </p>
                </div>
                <button
                    class="secondary"
                    :aria-expanded="preview"
                    @click="preview = !preview"
                >
                    {{ preview ? '收起示例' : '查看示例' }}
                </button>
            </div>
            <div v-if="preview" class="preview-grid">
                <article class="preview-message">
                    <span class="badge amber">學生端文案示例</span>
                    <h3>最近的你，還好嗎？</h3>
                    <p>
                        如果最近有些難熬，你不用一個人承擔。可以找信任的老師或身邊的人聊聊，讓我們一起想想下一步。
                    </p>
                    <p class="muted">提醒觸發條件與求助入口尚待確認。</p>
                </article>
                <article class="preview-message">
                    <span class="badge amber">教師端通知示例</span>
                    <h3>有一位學生需要您留意</h3>
                    <p>
                        示例學生 A
                        的紀錄符合待確認的關懷條件，建議先查看紀錄並了解近況。
                    </p>
                    <label
                        >示例類型<select v-model="kind">
                            <option>分數變化提醒</option>
                            <option>文字訊號待覆核</option>
                        </select></label
                    >
                    <p>
                        {{ kind }} ·
                        <strong>{{
                            read ? '已讀（本次示例）' : '未讀（本次示例）'
                        }}</strong>
                    </p>
                    <button class="secondary" @click="read = !read">
                        {{ read ? '重設為未讀' : '標記已讀（示例）' }}
                    </button>
                    <p class="muted">已讀只表示看過通知，不等於已完成關懷。</p>
                </article>
            </div>
        </section>
    </AppLayout>
</template>
<script setup>
import { ref } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import HelpTip from '../components/HelpTip.vue';
const preview = ref(false),
    read = ref(false),
    kind = ref('分數變化提醒');
</script>
