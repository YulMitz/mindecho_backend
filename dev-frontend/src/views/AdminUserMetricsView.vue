<template>
    <div class="admin-page">
        <header class="admin-header">
            <h1>
                User metrics
                <span v-if="user" class="muted user-summary">
                    — {{ user.name || '—' }} ({{ user.email }})
                </span>
            </h1>
            <div class="nav-links">
                <RouterLink to="/admin/users">← Users</RouterLink>
                <RouterLink
                    :to="`/admin/users/${encodeURIComponent(userId)}/chats`"
                >
                    Chats
                </RouterLink>
            </div>
        </header>

        <form class="admin-section filters" @submit.prevent="loadMetrics">
            <label>
                From
                <input v-model="from" type="date" />
            </label>
            <label>
                To
                <input v-model="to" type="date" />
            </label>
            <label>
                Scale
                <select v-model="scaleCode">
                    <option value="">All instruments</option>
                    <option
                        v-for="scale in scales"
                        :key="scale.code"
                        :value="scale.code"
                    >
                        {{ scale.name }} ({{ scale.questionCount }})
                    </option>
                </select>
            </label>
            <button class="filter-button" type="submit" :disabled="loading">
                Apply
            </button>
            <button
                class="filter-button download-button"
                type="button"
                :disabled="loading || downloading"
                @click="downloadMetrics"
            >
                {{ downloading ? 'Preparing workbook…' : '下載目前資料' }}
            </button>
        </form>

        <p v-if="error" class="error-msg admin-section">{{ error }}</p>

        <section class="admin-section metrics-section">
            <h2>每日自評</h2>
            <p v-if="loading" class="muted">Loading daily self-reports…</p>
            <p v-else-if="!dailyRecords.length" class="muted">
                No daily self-reports in this range.
            </p>
            <template v-else>
                <div
                    class="chart-wrap"
                    aria-label="Daily self-report score history"
                >
                    <svg viewBox="0 0 760 240" role="img">
                        <line
                            x1="44"
                            y1="12"
                            x2="44"
                            y2="212"
                            class="chart-axis"
                        />
                        <line
                            x1="44"
                            y1="212"
                            x2="744"
                            y2="212"
                            class="chart-axis"
                        />
                        <polyline
                            v-for="metric in dailyMetrics"
                            :key="metric.key"
                            :points="dailyLine(metric.key)"
                            :stroke="metric.color"
                            class="chart-line"
                        />
                    </svg>
                    <div class="chart-legend">
                        <span v-for="metric in dailyMetrics" :key="metric.key">
                            <i :style="{ background: metric.color }"></i
                            >{{ metric.label }}
                        </span>
                    </div>
                </div>

                <div class="table-scroll">
                    <table class="admin-table">
                        <thead>
                            <tr>
                                <th>Timestamp (Asia/Taipei)</th>
                                <th>Physical</th>
                                <th>Mental</th>
                                <th>Emotion</th>
                                <th>Sleep</th>
                                <th>Diet</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="record in dailyRecords" :key="record.id">
                                <td>{{ formatTaipei(record.entryDate) }}</td>
                                <td>{{ record.physical }}</td>
                                <td>{{ record.mental }}</td>
                                <td>{{ record.emotion }}</td>
                                <td>{{ record.sleep }}</td>
                                <td>{{ record.diet }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </template>
        </section>

        <section class="admin-section metrics-section">
            <h2>心理量表</h2>
            <p v-if="loading" class="muted">Loading questionnaire sessions…</p>
            <p v-else-if="!scaleRecords.length" class="muted">
                No questionnaire sessions in this range.
            </p>
            <template v-else>
                <div
                    class="chart-wrap"
                    aria-label="Questionnaire score history by instrument"
                >
                    <svg viewBox="0 0 760 240" role="img">
                        <line
                            x1="44"
                            y1="12"
                            x2="44"
                            y2="212"
                            class="chart-axis"
                        />
                        <line
                            x1="44"
                            y1="212"
                            x2="744"
                            y2="212"
                            class="chart-axis"
                        />
                        <polyline
                            v-for="series in scaleSeries"
                            :key="series.code"
                            :points="scaleLine(series.records)"
                            :stroke="series.color"
                            class="chart-line"
                        />
                    </svg>
                    <div class="chart-legend">
                        <span v-for="series in scaleSeries" :key="series.code">
                            <i :style="{ background: series.color }"></i
                            >{{ series.name }}
                        </span>
                    </div>
                </div>

                <div class="table-scroll">
                    <table class="admin-table">
                        <thead>
                            <tr>
                                <th>Timestamp (Asia/Taipei)</th>
                                <th>Instrument</th>
                                <th>Total score</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="record in scaleRecords" :key="record.id">
                                <td>{{ formatTaipei(record.createdAt) }}</td>
                                <td>
                                    {{ record.scaleName }} ({{
                                        record.scaleCode
                                    }})
                                </td>
                                <td>{{ record.totalScore ?? '—' }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </template>
        </section>
    </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import {
    downloadUserMetrics,
    getScales,
    getUserDailyQuestions,
    getUserScaleSessions,
} from '../api/admin.js';
import '../styles/admin.css';

const route = useRoute();
const userId = route.params.userId;
const user = ref(null);
const dailyRecords = ref([]);
const scaleRecords = ref([]);
const scales = ref([]);
const from = ref('');
const to = ref('');
const scaleCode = ref('');
const loading = ref(true);
const downloading = ref(false);
const error = ref('');
const appliedFilters = ref({ from: '', to: '' });

const dailyMetrics = [
    { key: 'physical', label: 'Physical', color: '#4f46e5' },
    { key: 'mental', label: 'Mental', color: '#0891b2' },
    { key: 'emotion', label: 'Emotion', color: '#db2777' },
    { key: 'sleep', label: 'Sleep', color: '#7c3aed' },
    { key: 'diet', label: 'Diet', color: '#16a34a' },
];
const chartColors = [
    '#4f46e5',
    '#0891b2',
    '#db2777',
    '#16a34a',
    '#ea580c',
    '#7c3aed',
];

const scaleSeries = computed(() => {
    const grouped = new Map();
    for (const record of scaleRecords.value) {
        if (!grouped.has(record.scaleCode)) {
            grouped.set(record.scaleCode, {
                code: record.scaleCode,
                name: record.scaleName,
                records: [],
            });
        }
        grouped.get(record.scaleCode).records.push(record);
    }
    return [...grouped.values()].map((series, index) => ({
        ...series,
        color: chartColors[index % chartColors.length],
    }));
});

function makePoints(records, valueOf, maxValue) {
    const sorted = [...records].sort(
        (left, right) =>
            new Date(left.entryDate || left.createdAt) -
            new Date(right.entryDate || right.createdAt)
    );
    const count = sorted.length;
    return sorted
        .map((record, index) => {
            const x = count === 1 ? 394 : 44 + (index / (count - 1)) * 700;
            const value = Number(valueOf(record)) || 0;
            const y = 212 - (value / Math.max(1, maxValue)) * 200;
            return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');
}

function dailyLine(key) {
    return makePoints(dailyRecords.value, (record) => record[key], 5);
}

function scaleLine(records) {
    const maxScore = Math.max(
        1,
        ...scaleRecords.value.map((record) => Number(record.totalScore) || 0)
    );
    return makePoints(records, (record) => record.totalScore, maxScore);
}

function formatTaipei(value) {
    if (!value) return '—';
    return new Intl.DateTimeFormat('zh-TW', {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    }).format(new Date(value));
}

async function loadMetrics() {
    loading.value = true;
    error.value = '';
    try {
        const filters = { from: from.value, to: to.value };
        const [dailyData, scaleData, scaleDataCatalogue] = await Promise.all([
            getUserDailyQuestions(userId, { ...filters, pageSize: 200 }),
            getUserScaleSessions(userId, {
                ...filters,
                scaleCode: scaleCode.value,
            }),
            getScales(),
        ]);
        user.value = dailyData.user || scaleData.user || null;
        dailyRecords.value = dailyData.records || [];
        scaleRecords.value = scaleData.records || [];
        scales.value = scaleDataCatalogue.scales || [];
        appliedFilters.value = { ...filters };
    } catch (err) {
        error.value = err.message || 'Failed to load user metrics.';
        dailyRecords.value = [];
        scaleRecords.value = [];
    } finally {
        loading.value = false;
    }
}

async function downloadMetrics() {
    downloading.value = true;
    error.value = '';
    try {
        await downloadUserMetrics(userId, appliedFilters.value);
    } catch (err) {
        error.value = err.message || 'Failed to export user metrics.';
    } finally {
        downloading.value = false;
    }
}

onMounted(loadMetrics);
</script>

<style scoped>
.user-summary {
    font-weight: 400;
    font-size: 14px;
}

.filters {
    display: flex;
    align-items: end;
    flex-wrap: wrap;
    gap: 12px;
}

.filters label {
    display: grid;
    gap: 5px;
    color: #4b5563;
    font-size: 12px;
}

.filters input,
.filters select {
    min-width: 160px;
    border: 1px solid #d1d5db;
    border-radius: 6px;
    padding: 7px 9px;
    background: white;
}

.filter-button {
    border: 0;
    border-radius: 6px;
    padding: 8px 16px;
    color: white;
    background: #4f46e5;
    cursor: pointer;
}

.filter-button:disabled {
    cursor: wait;
    opacity: 0.65;
}

.download-button {
    background: #047857;
}

.metrics-section h2 {
    font-size: 17px;
}

.chart-wrap {
    margin-bottom: 18px;
    overflow-x: auto;
}

.chart-wrap svg {
    display: block;
    min-width: 620px;
    width: 100%;
    height: 240px;
    background: #fafafa;
    border-radius: 8px;
}

.chart-axis {
    stroke: #d1d5db;
    stroke-width: 1;
}

.chart-line {
    fill: none;
    stroke-width: 3;
    stroke-linecap: round;
    stroke-linejoin: round;
}

.chart-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    margin-top: 8px;
    color: #4b5563;
    font-size: 12px;
}

.chart-legend span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}

.chart-legend i {
    width: 10px;
    height: 10px;
    border-radius: 50%;
}

.table-scroll {
    overflow-x: auto;
}

.metrics-section .admin-table tbody tr {
    cursor: default;
}
</style>
