<template>
    <main class="page">
        <header>
            <div>
                <RouterLink to="/users">← Users</RouterLink>
                <h1>User metrics</h1>
            </div>
        </header>
        <form class="card filters" @submit.prevent="load">
            <label>From<input v-model="from" type="date" /></label
            ><label>To<input v-model="to" type="date" /></label
            ><label
                >Scale<select v-model="scaleCode">
                    <option value="">All</option>
                    <option
                        v-for="scale in scales"
                        :key="scale.code"
                        :value="scale.code"
                    >
                        {{ scale.name }}
                    </option>
                </select></label
            ><button>Apply</button
            ><button type="button" class="secondary" @click="exportCurrent">
                Export XLSX
            </button>
        </form>
        <p v-if="error" class="error">{{ error }}</p>
        <section class="card">
            <h2>Daily self-reports</h2>
            <table>
                <thead>
                    <tr>
                        <th>Date</th>
                        <th>Physical</th>
                        <th>Mental</th>
                        <th>Emotion</th>
                        <th>Sleep</th>
                        <th>Diet</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="row in daily" :key="row.id">
                        <td>{{ date(row.entryDate) }}</td>
                        <td>{{ row.physical }}</td>
                        <td>{{ row.mental }}</td>
                        <td>{{ row.emotion }}</td>
                        <td>{{ row.sleep }}</td>
                        <td>{{ row.diet }}</td>
                    </tr>
                </tbody>
            </table>
            <p v-if="!daily.length" class="muted">No records.</p>
        </section>
        <section class="card">
            <h2>Questionnaires</h2>
            <table>
                <thead>
                    <tr>
                        <th>Date</th>
                        <th>Instrument</th>
                        <th>Score</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="row in sessions" :key="row.id">
                        <td>{{ date(row.createdAt) }}</td>
                        <td>{{ row.scaleName }}</td>
                        <td>{{ row.totalScore ?? '—' }}</td>
                    </tr>
                </tbody>
            </table>
            <p v-if="!sessions.length" class="muted">No records.</p>
        </section>
    </main>
</template>
<script setup>
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import {
    exportMetrics,
    getDailyQuestions,
    getScales,
    getScaleSessions,
} from '../api/admin.js';
const route = useRoute();
const userId = route.params.userId;
const from = ref('');
const to = ref('');
const scaleCode = ref('');
const daily = ref([]);
const sessions = ref([]);
const scales = ref([]);
const error = ref('');
const filters = () => ({ from: from.value, to: to.value });
async function load() {
    error.value = '';
    try {
        const [d, s, catalogue] = await Promise.all([
            getDailyQuestions(userId, { ...filters(), pageSize: 200 }),
            getScaleSessions(userId, {
                ...filters(),
                scaleCode: scaleCode.value,
            }),
            getScales(),
        ]);
        daily.value = d.records || [];
        sessions.value = s.records || [];
        scales.value = catalogue.scales || [];
    } catch (reason) {
        error.value = reason.message;
    }
}
async function exportCurrent() {
    try {
        await exportMetrics(userId, filters());
    } catch (reason) {
        error.value = reason.message;
    }
}
const date = (value) => new Date(value).toLocaleString();
onMounted(load);
</script>
