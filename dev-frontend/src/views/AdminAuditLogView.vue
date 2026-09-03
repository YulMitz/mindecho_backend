<template>
    <div class="admin-page">
        <header class="admin-header">
            <h1>Audit log</h1>
            <div class="nav-links">
                <RouterLink to="/main">← Main</RouterLink
                ><RouterLink to="/admin/applications">Applications</RouterLink
                ><RouterLink to="/admin/organizations"
                    >Organizations</RouterLink
                >
            </div>
        </header>
        <form class="admin-section filters" @submit.prevent="load">
            <input v-model="filters.actorId" placeholder="Actor ID" /><input
                v-model="filters.subjectId"
                placeholder="Subject ID"
            /><input
                v-model="filters.organizationId"
                placeholder="Organization ID"
            /><input v-model="filters.from" type="date" /><input
                v-model="filters.to"
                type="date"
            /><button>Filter</button>
        </form>
        <section class="admin-section">
            <p v-if="error" class="error-msg">{{ error }}</p>
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Time</th>
                        <th>Actor</th>
                        <th>Action</th>
                        <th>Resource</th>
                        <th>Subjects</th>
                        <th>Outcome</th>
                        <th>IP</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="log in logs" :key="log.id">
                        <td>{{ new Date(log.createdAt).toLocaleString() }}</td>
                        <td>{{ log.actorClass }}<br />{{ log.actorId }}</td>
                        <td>{{ log.action }}</td>
                        <td>
                            {{ log.resource }}<br />{{ log.exportFormat || '' }}
                        </td>
                        <td>{{ log.subjectIds.join(', ') }}</td>
                        <td>{{ log.outcome }}</td>
                        <td>{{ log.ipAddress }}</td>
                    </tr>
                </tbody>
            </table>
        </section>
    </div>
</template>
<script setup>
import { onMounted, reactive, ref } from 'vue';
import { getAuditLog } from '../api/admin.js';
import '../styles/admin.css';
const filters = reactive({
    actorId: '',
    subjectId: '',
    organizationId: '',
    from: '',
    to: '',
});
const logs = ref([]);
const error = ref('');
async function load() {
    try {
        logs.value = (await getAuditLog(filters)).logs || [];
    } catch (reason) {
        error.value = reason.message;
    }
}
onMounted(load);
</script>
<style scoped>
.filters {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
}
.filters input {
    padding: 7px;
}
</style>
