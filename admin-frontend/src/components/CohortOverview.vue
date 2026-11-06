<template>
    <section class="panel cohort-panel" aria-labelledby="cohort-heading">
        <div class="section-heading">
            <div>
                <p class="eyebrow">看見整體，也看見資料的空白</p>
                <h2 id="cohort-heading">全體學生統計</h2>
            </div>
            <HelpTip
                label="全體統計範圍"
                text="涵蓋您目前可見的全部學生，包含停用帳號；不受下方名單的搜尋、篩選或分頁影響。平均分數只納入期間內有有效分數的人，未填答者不當成 0 分。"
            />
        </div>
        <form class="filters cohort-filters" @submit.prevent="load">
            <label
                >統計期間<select v-model="days">
                    <option :value="7">7 個完整日</option>
                    <option :value="30">30 個完整日</option>
                    <option :value="90">90 個完整日</option>
                </select></label
            >
            <label
                >截至日期（台北時間）<input
                    v-model="to"
                    type="date"
                    required
                    :max="latestDate"
            /></label>
            <button type="submit" :disabled="busy">
                {{ busy ? '統計中…' : '套用統計期間' }}
            </button>
        </form>
        <p class="muted cohort-caption">
            截至日期最晚為昨日，讓每天都有完整的填答時間。
        </p>
        <div v-if="busy" class="skeleton" role="status">
            正在彙整全部可見學生的資料…
        </div>
        <div v-else-if="error" class="notice error" role="alert">
            <p>無法載入全體統計。{{ error }}</p>
            <button class="secondary" @click="load">重新載入統計</button>
        </div>
        <template v-else-if="data">
            <p class="cohort-period" role="status">
                {{ date(data.window.from) }} — {{ date(data.window.to) }} · 全部
                {{ data.totalStudents }} 位可見學生
            </p>
            <div v-if="!data.totalStudents" class="empty">
                <h3>目前尚無可見學生</h3>
                <p>學生加入機構後，即可在這裡查看整體統計。</p>
            </div>
            <template v-else>
                <div class="cohort-coverage" aria-label="填答涵蓋率">
                    <div>
                        <span>有每日自評</span
                        ><strong
                            >{{ data.participation.daily }}
                            <small>/ {{ data.totalStudents }} 位</small></strong
                        ><span
                            >{{ percent(data.participation.daily) }}%
                            的可見學生</span
                        >
                    </div>
                    <div>
                        <span>有心理量表分數</span
                        ><strong
                            >{{ data.participation.scales }}
                            <small>/ {{ data.totalStudents }} 位</small></strong
                        ><span
                            >{{ percent(data.participation.scales) }}%
                            的可見學生</span
                        >
                    </div>
                    <div>
                        <span>期間內無有效分數</span
                        ><strong
                            >{{ data.totalStudents - data.participation.any }}
                            <small>位</small></strong
                        ><span>自評與量表皆無資料</span>
                    </div>
                </div>
                <p class="insight">
                    本期
                    {{
                        data.participation.any
                    }}
                    位學生有可用分數。平均值反映這些填答學生，未必代表全體學生；沒有紀錄也不代表沒有需要。
                </p>

                <div class="section-heading cohort-section">
                    <h3>每日自評 · 每位學生等權重</h3>
                    <HelpTip
                        label="自評平均如何計算"
                        text="先計算每位學生在本期的各項平均，再平均所有學生的分數，因此常填答者不會佔比較大。中位數是學生平均分數排序後的中間值；範圍是其中的最低至最高值。各項獨立計算，不混成總分。"
                    />
                </div>
                <div class="cohort-dimensions">
                    <article
                        v-for="item in data.daily.dimensions"
                        :key="item.key"
                        class="cohort-dimension"
                    >
                        <div class="cohort-dimension-heading">
                            <h4>{{ labelFor(item.key) }}</h4>
                            <strong
                                >{{ score(item.mean)
                                }}<small v-if="item.mean !== null">
                                    分</small
                                ></strong
                            >
                        </div>
                        <div
                            class="cohort-score-track"
                            role="img"
                            :aria-label="`${labelFor(item.key)}平均 ${score(item.mean)} 分，${item.participants} 位學生`"
                        >
                            <span
                                v-if="item.mean !== null"
                                :style="{
                                    left: `${position(Math.min(0, item.mean))}%`,
                                    width: `${Math.abs(position(item.mean) - position(0))}%`,
                                }"
                            ></span>
                        </div>
                        <p>
                            {{ item.participants }} 位 ·
                            {{ item.records }} 筆有效紀錄
                        </p>
                        <p>
                            中位數 {{ score(item.median) }}<br />範圍
                            {{ range(item) }}
                        </p>
                        <p class="cohort-change">{{ change(item) }}</p>
                    </article>
                </div>
                <p class="muted cohort-caption">
                    長條共用觀察刻度 {{ score(domain.min) }}–{{
                        score(domain.max)
                    }}
                    分，不代表量表上下限。
                </p>
                <details class="cohort-method">
                    <summary>如何閱讀「同群變化」與平均分數？</summary>
                    <p>
                        同群變化只比較前後兩期都有資料的同一批學生，先計算每人的分數差，再取平均；因此可能與畫面上全體平均的差不同。前期為
                        {{ date(data.window.previousFrom) }} 至
                        {{
                            date(data.window.previousTo)
                        }}。人數少或填答不齊時，需搭配個別紀錄理解。
                    </p>
                    <p>
                        增加或減少只描述數字。分數方向與意義需依題目版本判讀，這裡不將變化解讀為改善、惡化或診斷。
                    </p>
                </details>

                <div class="section-heading cohort-section">
                    <h3>每日平均走勢</h3>
                    <label
                        >走勢項目<select v-model="dimension">
                            <option
                                v-for="item in dimensions"
                                :key="item.key"
                                :value="item.key"
                            >
                                {{ item.label }}
                            </option>
                        </select></label
                    >
                    <HelpTip
                        label="每日平均走勢"
                        text="每個點為當天填答學生的平均分數；同一天同一人若有多筆，先平均個人分數。滑鼠移到點上、觸控點選或用 Tab 查看平均與人數。每日填答群體可能不同，不能直接推論同一批學生的變化；缺資料的日期保留斷線。"
                    />
                </div>
                <TrendChart
                    :points="points"
                    :label="labelFor(dimension)"
                    aggregate
                />
                <details class="cohort-method">
                    <summary>查看走勢的每日數值與人數</summary>
                    <div class="table-wrap">
                        <table>
                            <thead>
                                <tr>
                                    <th>日期（台北時間）</th>
                                    <th>{{ labelFor(dimension) }}平均</th>
                                    <th>填答學生</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="point in points" :key="point.id">
                                    <td>{{ date(point.date) }}</td>
                                    <td>{{ score(point.value) }}</td>
                                    <td>{{ point.participants }} 位</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </details>

                <div class="section-heading cohort-section">
                    <h3>心理量表 · 每人本期最近一次有效分數</h3>
                    <HelpTip
                        label="心理量表統計"
                        text="每種量表分開計算。每位學生取本期最近一次有數值的總分，空分數不覆蓋較早的有效紀錄。各量表的計分方式、題數與方向可能不同，不能直接比較不同量表的平均高低。本期與前期皆有資料者才納入同群變化。"
                    />
                </div>
                <div v-if="!data.scales.length" class="empty compact">
                    目前沒有可用的心理量表。
                </div>
                <template v-else>
                    <div class="filters cohort-scale-filters">
                        <label
                            >量表顯示<select v-model="scaleFilter">
                                <option value="all">全部量表</option>
                                <option value="answered">本期有填答</option>
                            </select></label
                        ><label
                            >排序方式<select v-model="scaleSort">
                                <option value="name">量表名稱</option>
                                <option value="participants">
                                    填答人數多到少
                                </option>
                            </select></label
                        >
                    </div>
                    <p v-if="!visibleScales.length" class="empty compact">
                        本期沒有有效的量表分數。可調整統計期間或顯示全部量表。
                    </p>
                    <div v-else class="table-wrap">
                        <table class="cohort-scales">
                            <thead>
                                <tr>
                                    <th>量表與說明</th>
                                    <th>填答人數</th>
                                    <th>平均分數</th>
                                    <th>中位數</th>
                                    <th>分數範圍</th>
                                    <th>同群變化</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr
                                    v-for="item in visibleScales"
                                    :key="item.code"
                                >
                                    <th scope="row">
                                        <span>{{ item.name }}</span
                                        ><HelpTip
                                            :label="item.name"
                                            :text="
                                                item.description ||
                                                scaleHelp[item.code] ||
                                                '請依本系統採用的題目版本及計分方式判讀。'
                                            "
                                        /><small>{{ item.code }}</small>
                                    </th>
                                    <td>
                                        {{ item.participants }} 位<br /><small
                                            >{{ percent(item.participants) }}%
                                            涵蓋率</small
                                        >
                                    </td>
                                    <td class="cohort-score">
                                        {{ score(item.mean) }}
                                    </td>
                                    <td>{{ score(item.median) }}</td>
                                    <td>{{ range(item) }}</td>
                                    <td>{{ change(item) }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </template>
            </template>
        </template>
    </section>
</template>
<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import HelpTip from './HelpTip.vue';
import TrendChart from './TrendChart.vue';
import { getCohortAggregate } from '../api/admin.js';
import { date, dimensions, scaleHelp } from '../utils/presentation.js';
const latestDate = new Date(Date.now() + 8 * 3600000 - 86400000)
    .toISOString()
    .slice(0, 10);
const days = ref(30),
    to = ref(latestDate),
    busy = ref(false),
    error = ref(''),
    data = ref(null);
const dimension = ref('mental'),
    scaleFilter = ref('all'),
    scaleSort = ref('name');
let generation = 0;
onBeforeUnmount(() => {
    generation++;
});
const score = (value) => (value == null ? '無資料' : value.toFixed(2));
const labelFor = (key) =>
    dimensions.find((item) => item.key === key)?.label || key;
const range = (item) =>
    item.min === null ? '無資料' : `${score(item.min)}–${score(item.max)}`;
const percent = (count) =>
    data.value.totalStudents
        ? Math.round((count / data.value.totalStudents) * 100)
        : 0;
function change(item) {
    const { participants, change } = item.comparison;
    if (!participants) return '無同群資料可比較';
    return `同群 ${participants} 位：${change === 0 ? '持平' : `${change > 0 ? '增加' : '減少'} ${score(Math.abs(change))} 分`}`;
}
const domain = computed(() => {
    const values =
        data.value?.daily.dimensions
            .map((item) => item.mean)
            .filter((value) => value !== null) || [];
    return { min: Math.min(0, ...values), max: Math.max(5, ...values) };
});
const position = (value) =>
    ((value - domain.value.min) / (domain.value.max - domain.value.min)) * 100;
const points = computed(() =>
    (data.value?.daily.byDay || []).map((day) => {
        const item = day.dimensions.find(
            (entry) => entry.key === dimension.value
        );
        return {
            id: day.date,
            date: day.date,
            time: Date.parse(`${day.date}T00:00:00+08:00`),
            value: item.mean,
            participants: item.participants,
        };
    })
);
const visibleScales = computed(() =>
    (data.value?.scales || [])
        .filter((item) => scaleFilter.value === 'all' || item.participants)
        .sort((a, b) =>
            scaleSort.value === 'participants'
                ? b.participants - a.participants ||
                  a.code.localeCompare(b.code)
                : a.name.localeCompare(b.name, 'zh-TW')
        )
);
async function load() {
    const request = ++generation;
    busy.value = true;
    error.value = '';
    data.value = null;
    try {
        const result = await getCohortAggregate({
            days: days.value,
            to: to.value,
        });
        if (request === generation) data.value = result;
    } catch (reason) {
        if (request === generation) error.value = reason.message;
    } finally {
        if (request === generation) busy.value = false;
    }
}
onMounted(load);
</script>
<style scoped>
.cohort-panel {
    border-top: 3px solid #668868;
}
.cohort-filters {
    margin-top: 26px;
    max-width: 720px;
}
.cohort-caption {
    font-size: 0.875rem;
    margin: 12px 0 24px;
}
.cohort-period {
    padding-block: 16px;
    border-block: 1px solid var(--line);
    color: var(--muted);
}
.cohort-coverage {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 26px;
    margin-block: 28px;
}
.cohort-coverage > div {
    display: grid;
    gap: 5px;
}
.cohort-coverage strong {
    font-size: 2rem;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
}
.cohort-coverage small {
    font-size: 1rem;
    font-weight: 400;
    color: var(--muted);
}
.cohort-coverage span {
    color: var(--muted);
}
.cohort-section {
    margin-top: 34px;
    padding-top: 24px;
    border-top: 1px solid var(--line);
}
.cohort-section h3 {
    margin: 0;
    font-size: 1.125rem;
}
.cohort-dimensions {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 22px;
    margin-top: 20px;
}
.cohort-dimension {
    min-width: 0;
}
.cohort-dimension-heading h4 {
    font-size: 1rem;
    margin: 0 0 10px;
    font-weight: 500;
}
.cohort-dimension-heading strong {
    font-size: 1.9rem;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
}
.cohort-dimension-heading small {
    font-size: 0.875rem;
    color: var(--muted);
}
.cohort-dimension p {
    font-size: 0.875rem;
    margin: 10px 0;
    color: var(--muted);
}
.cohort-score-track {
    position: relative;
    height: 10px;
    margin-top: 16px;
    background: #edf1e7;
    border-radius: 2px;
    overflow: hidden;
}
.cohort-score-track span {
    position: absolute;
    height: 100%;
    background: #668868;
}
.cohort-dimension .cohort-change {
    color: var(--ink);
    border-top: 1px solid var(--line);
    padding-top: 12px;
}
.cohort-method {
    margin-top: 20px;
    background: #f7f8f4;
    border-radius: 6px;
    padding: 12px 18px;
}
.cohort-method summary {
    cursor: pointer;
    min-height: 44px;
    align-content: center;
    color: var(--accent);
}
.cohort-method p {
    margin-top: 12px;
    max-width: 90ch;
}
.cohort-scale-filters {
    margin-block: 22px;
    max-width: 560px;
}
.cohort-scales th[scope='row'] {
    background: transparent;
    color: var(--ink);
    min-width: 200px;
    max-width: 320px;
    white-space: normal;
}
.cohort-scales th small {
    display: block;
    color: var(--muted);
}
.cohort-score {
    font-size: 1.2rem;
    font-variant-numeric: tabular-nums;
}
@media (max-width: 1100px) {
    .cohort-dimensions {
        grid-template-columns: repeat(3, minmax(0, 1fr));
        row-gap: 24px;
    }
}
@media (max-width: 700px) {
    .cohort-coverage {
        grid-template-columns: 1fr;
        gap: 18px;
    }
    .cohort-coverage > div {
        padding-bottom: 14px;
        border-bottom: 1px solid var(--line);
    }
    .cohort-dimensions {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 22px 16px;
    }
    .cohort-filters button {
        width: 100%;
    }
}
</style>
