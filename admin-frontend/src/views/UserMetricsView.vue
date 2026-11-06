<template>
    <AppLayout>
        <RouterLink class="back-link" to="/students">← 回個別學生查詢</RouterLink>
        <header class="page-heading">
            <div>
                <h1>學生近況與日記</h1>
                <p class="student-code muted">{{ userId }}</p>
            </div>
            <RouterLink
                class="button secondary"
                :to="{ path: '/cases', query: { student: userId } }"
                >建立通報／轉介草稿</RouterLink
            >
        </header>
        <form class="panel filters" @submit.prevent="applyFilters">
            <label
                >開始日期<input
                    v-model="from"
                    type="date"
                    :max="to || undefined" /></label
            ><label
                >結束日期<input
                    v-model="to"
                    type="date"
                    :min="from || undefined" /></label
            ><button :disabled="loading">套用日期</button
            ><button
                type="button"
                class="quiet"
                :disabled="loading"
                @click="resetDates"
            >
                全部日期</button
            ><span class="muted">以台北時間查詢</span>
        </form>
        <p v-if="error" class="notice error" role="alert">
            {{ error }}
            <button class="secondary" @click="load">重新載入</button>
        </p>
        <div class="section-tabs" role="tablist" aria-label="學生紀錄分類">
            <button
                v-for="item in tabs"
                :id="`tab-${item.key}`"
                :key="item.key"
                role="tab"
                :tabindex="tab === item.key ? 0 : -1"
                @keydown="moveTab($event, item.key)"
                :aria-selected="tab === item.key"
                aria-controls="record-panel"
                :class="{ active: tab === item.key }"
                @click="tab = item.key"
            >
                {{ item.label }}
            </button>
        </div>
        <div v-if="loading" class="skeleton" role="status">
            正在載入學生紀錄…
        </div>
        <section
            v-else-if="!error"
            id="record-panel"
            role="tabpanel"
            :aria-labelledby="`tab-${tab}`"
        >
            <template v-if="tab === 'daily'">
                <section class="panel">
                    <div class="section-heading">
                        <h2>
                            每日自評趨勢
                            <HelpTip
                                label="每日自評趨勢"
                                text="圖表呈現學生各次自評。橫軸是填答時間，縱軸是原始分數；分數的增減並不直接等同好轉或惡化。缺少資料時不補 0。"
                            />
                        </h2>
                        <label
                            >觀察項目<select v-model="dimension">
                                <option
                                    v-for="d in dimensions"
                                    :key="d.key"
                                    :value="d.key"
                                >
                                    {{ d.label }}
                                </option>
                            </select></label
                        >
                    </div>
                    <TrendChart :points="dailyPoints" :label="dimensionLabel" />
                    <div class="insight">
                        <strong>如何看這張圖</strong>
                        <p>
                            留意同一項目的連續變化，並搭配日記與談話理解原因。這裡顯示原始分數，不自動判定心理風險。
                        </p>
                    </div>
                </section>
                <section class="panel">
                    <div class="section-heading">
                        <h2>自評原始紀錄</h2>
                        <button
                            class="secondary"
                            :disabled="exporting"
                            @click="exportCurrent"
                        >
                            {{
                                exporting
                                    ? '匯出中…'
                                    : '匯出自評與全部量表 XLSX'
                            }}
                        </button>
                    </div>
                    <p class="muted">
                        已載入 {{ daily.length }} /
                        {{
                            dailyTotal
                        }}
                        筆，依日期由新到舊。圖表使用已載入的資料。
                    </p>
                    <div v-if="daily.length" class="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th scope="col">日期</th>
                                    <th
                                        v-for="d in dimensions"
                                        :key="d.key"
                                        scope="col"
                                    >
                                        {{ d.label }}
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="row in daily" :key="row.id">
                                    <td>{{ date(row.entryDate, true) }}</td>
                                    <td v-for="d in dimensions" :key="d.key">
                                        {{ row[d.key] ?? '未填答' }}
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                    <p v-else class="empty">
                        這段期間沒有自評紀錄，試著調整日期範圍。
                    </p>
                    <button
                        v-if="daily.length < dailyTotal"
                        class="secondary load-more"
                        :disabled="moreBusy"
                        @click="moreDaily"
                    >
                        {{ moreBusy ? '載入中…' : '載入更早的 200 筆' }}
                    </button>
                </section>
            </template>
            <template v-if="tab === 'scales'">
                <section class="panel">
                    <div class="section-heading">
                        <h2>心理量表紀錄</h2>
                        <label
                            >選擇量表<select v-model="scaleCode">
                                <option value="">全部量表</option>
                                <option
                                    v-for="scale in scales"
                                    :key="scale.code"
                                    :value="scale.code"
                                >
                                    {{ scale.name }}（{{ scale.code }}）
                                </option>
                            </select></label
                        >
                    </div>
                    <div class="notice">
                        <strong>先認識量表，再理解分數</strong>
                        <p>
                            各量表的計分方向與範圍不同；本系統的作答版本也可能與標準版本不同，不能一律以「低分」判斷風險。
                        </p>
                    </div>
                    <template v-if="scaleCode"
                        ><p>
                            {{
                                selectedScale?.description ||
                                scaleHelp[scaleCode] ||
                                '請向機構確認此量表的用途、版本與計分方式。'
                            }}
                        </p>
                        <TrendChart
                            :points="scalePoints"
                            :label="selectedScale?.name || scaleCode"
                    /></template>
                    <p v-else class="muted">
                        選擇單一量表即可查看分數趨勢，避免混合不同計分尺度。
                    </p>
                    <div v-if="filteredSessions.length" class="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th scope="col">填答日期</th>
                                    <th scope="col">量表與說明</th>
                                    <th scope="col">原始分數</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr
                                    v-for="row in filteredSessions"
                                    :key="row.id"
                                >
                                    <td>{{ date(row.createdAt, true) }}</td>
                                    <td>
                                        {{ row.scaleName }}
                                        <HelpTip
                                            :label="row.scaleName"
                                            :text="helpForScale(row.scaleCode)"
                                        />
                                    </td>
                                    <td>
                                        <strong>{{
                                            row.totalScore ?? '未計分'
                                        }}</strong>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                    <p v-else class="empty">這段期間沒有此量表的填答紀錄。</p>
                </section>
            </template>
            <template v-if="tab === 'diary'">
                <div class="notice warm">
                    <strong>日記內容尚未去辨識化</strong>
                    <p>
                        學生基本資料以代碼呈現；下方日記仍可能包含人名、地名與專有名詞。內容閱讀已納入存取紀錄。
                    </p>
                </div>
                <p v-if="diaryError" role="alert" class="notice error">
                    無法載入日記。{{ diaryError }}
                    <button class="secondary" @click="loadDiaries(1)">
                        重試
                    </button>
                </p>
                <div v-if="diaryBusy" class="skeleton" role="status">
                    正在載入日記…
                </div>
                <section v-else-if="!diaryError" class="panel">
                    <div class="section-heading">
                        <h2>學生的日記</h2>
                        <span class="muted">共 {{ diaryTotal }} 篇</span>
                    </div>
                    <p class="muted">依日期由新到舊；點選日期展開全文。</p>
                    <div v-if="!diaries.length" class="empty">
                        <h3>這段期間還沒有日記</h3>
                        <p>可以調整日期範圍，或先看看學生的自評紀錄。</p>
                    </div>
                    <details
                        v-for="entry in diaries"
                        :key="entry.id"
                        class="diary-entry"
                    >
                        <summary>
                            <span>{{ date(entry.entryDate, true) }}</span
                            ><span class="badge neutral"
                                >心情：{{
                                    moodLabels[entry.mood] || '未標示'
                                }}</span
                            ><span class="read-label">閱讀全文</span>
                        </summary>
                        <p class="diary-content">{{ entry.content }}</p>
                    </details>
                    <div v-if="diaryTotal" class="pagination">
                        <span
                            >第 {{ diaryPage }} /
                            {{ Math.ceil(diaryTotal / 20) }} 頁</span
                        >
                        <div>
                            <button
                                class="secondary"
                                :disabled="diaryPage <= 1"
                                @click="loadDiaries(diaryPage - 1)"
                            >
                                上一頁</button
                            ><button
                                class="secondary"
                                :disabled="diaryPage * 20 >= diaryTotal"
                                @click="loadDiaries(diaryPage + 1)"
                            >
                                下一頁
                            </button>
                        </div>
                    </div>
                </section>
            </template>
        </section>
        <p v-if="actionError" class="notice error" role="alert">
            {{ actionError }}
        </p>
    </AppLayout>
</template>
<script setup>
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import AppLayout from '../components/AppLayout.vue';
import HelpTip from '../components/HelpTip.vue';
import TrendChart from '../components/TrendChart.vue';
import {
    exportMetrics,
    getDailyQuestions,
    getScales,
    getScaleSessions,
    getDiaries,
} from '../api/admin.js';
import {
    chartPoints,
    date,
    dateFilters,
    dimensions,
    moodLabels,
    scaleHelp,
} from '../utils/presentation.js';
const route = useRoute(),
    userId = computed(() => String(route.params.userId));
const from = ref(''),
    to = ref(''),
    applied = ref({}),
    tab = ref('daily'),
    dimension = ref('mental'),
    scaleCode = ref('');
const daily = ref([]),
    dailyTotal = ref(0),
    dailyPage = ref(1),
    sessions = ref([]),
    scales = ref([]);
const diaries = ref([]),
    diaryTotal = ref(0),
    diaryPage = ref(1),
    diaryError = ref(''),
    diaryBusy = ref(false),
    diaryLoaded = ref(false);
const error = ref(''),
    actionError = ref(''),
    loading = ref(false),
    moreBusy = ref(false),
    exporting = ref(false);
let generation = 0,
    diaryRequest = 0;
const tabs = [
    { key: 'daily', label: '每日自評' },
    { key: 'scales', label: '心理量表' },
    { key: 'diary', label: '日記內容' },
];
function moveTab(event, current) {
    const index = tabs.findIndex((t) => t.key === current);
    const next = {
        ArrowRight: (index + 1) % tabs.length,
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tab.value = tabs[next].key;
    document.getElementById(`tab-${tab.value}`)?.focus();
}
const dimensionLabel = computed(
    () => dimensions.find((d) => d.key === dimension.value).label
);
const dailyPoints = computed(() => chartPoints(daily.value, dimension.value));
const selectedScale = computed(() =>
    scales.value.find((s) => s.code === scaleCode.value)
);
const filteredSessions = computed(() =>
    sessions.value.filter(
        (s) => !scaleCode.value || s.scaleCode === scaleCode.value
    )
);
const scalePoints = computed(() =>
    chartPoints(filteredSessions.value, 'totalScore', 'createdAt')
);
const helpForScale = (code) =>
    scales.value.find((s) => s.code === code)?.description ||
    scaleHelp[code] ||
    '請向機構確認此量表的用途與計分方式。';
async function load() {
    const request = ++generation;
    ++diaryRequest;
    loading.value = true;
    error.value = '';
    actionError.value = '';
    daily.value = [];
    sessions.value = [];
    diaries.value = [];
    diaryLoaded.value = false;
    diaryError.value = '';
    diaryBusy.value = false;
    moreBusy.value = false;
    try {
        const [d, s, c] = await Promise.all([
            getDailyQuestions(userId.value, {
                ...applied.value,
                page: 1,
                pageSize: 200,
            }),
            getScaleSessions(userId.value, applied.value),
            getScales(),
        ]);
        if (request !== generation) return;
        daily.value = d.records || [];
        dailyTotal.value = d.pagination?.total ?? daily.value.length;
        dailyPage.value = 1;
        sessions.value = s.records || [];
        scales.value = c.scales || [];
    } catch (reason) {
        if (request === generation)
            error.value = `無法載入學生紀錄。${reason.message}`;
    } finally {
        if (request === generation) {
            loading.value = false;
            if (!error.value && tab.value === 'diary') loadDiaries(1);
        }
    }
}
function applyFilters() {
    if (from.value && to.value && from.value > to.value) {
        actionError.value = '開始日期不可晚於結束日期。';
        return;
    }
    applied.value = dateFilters(from.value, to.value);
    load();
}
function resetDates() {
    from.value = '';
    to.value = '';
    applyFilters();
}
async function moreDaily() {
    moreBusy.value = true;
    actionError.value = '';
    const current = generation;
    try {
        const d = await getDailyQuestions(userId.value, {
            ...applied.value,
            page: dailyPage.value + 1,
            pageSize: 200,
        });
        if (current !== generation) return;
        daily.value.push(...d.records);
        dailyTotal.value = d.pagination.total;
        dailyPage.value++;
    } catch (reason) {
        if (current === generation) actionError.value = reason.message;
    } finally {
        if (current === generation) moreBusy.value = false;
    }
}
async function loadDiaries(page) {
    const request = ++diaryRequest;
    diaryBusy.value = true;
    diaryError.value = '';
    diaries.value = [];
    try {
        const d = await getDiaries(userId.value, {
            ...applied.value,
            page,
            pageSize: 20,
        });
        if (request !== diaryRequest) return;
        diaries.value = d.records || [];
        diaryTotal.value = d.pagination.total;
        diaryPage.value = page;
        diaryLoaded.value = true;
    } catch (reason) {
        if (request === diaryRequest) diaryError.value = reason.message;
    } finally {
        if (request === diaryRequest) diaryBusy.value = false;
    }
}
async function exportCurrent() {
    exporting.value = true;
    actionError.value = '';
    try {
        await exportMetrics(userId.value, applied.value);
    } catch (reason) {
        actionError.value = `匯出失敗，請重試。${reason.message}`;
    } finally {
        exporting.value = false;
    }
}
watch(tab, (value) => {
    if (
        value === 'diary' &&
        !loading.value &&
        !diaryLoaded.value &&
        !diaryBusy.value &&
        !error.value
    )
        loadDiaries(1);
});
watch(
    userId,
    () => {
        tab.value = 'daily';
        from.value = '';
        to.value = '';
        applied.value = {};
        scaleCode.value = '';
        load();
    },
    { immediate: true }
);
</script>
