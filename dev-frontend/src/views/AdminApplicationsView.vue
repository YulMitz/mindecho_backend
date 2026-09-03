<template>
    <div class="admin-page">
        <header class="admin-header">
            <h1>Practitioner applications</h1>
            <div class="nav-links">
                <RouterLink to="/main">← Main</RouterLink
                ><RouterLink to="/admin/organizations">Organizations</RouterLink
                ><RouterLink to="/admin/audit-log">Audit log</RouterLink>
            </div>
        </header>
        <section class="admin-section">
            <label
                >State
                <select v-model="state" @change="load">
                    <option value="">All</option>
                    <option>PENDING</option>
                    <option>APPROVED</option>
                    <option>REJECTED</option>
                </select></label
            >
            <p v-if="error" class="error-msg">{{ error }}</p>
            <p v-if="initialPassword" class="password">
                Initial password (shown once):
                <strong>{{ initialPassword }}</strong>
            </p>
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Applicant</th>
                        <th>Organization</th>
                        <th>Evidence</th>
                        <th>State</th>
                        <th>Actions</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="item in applications" :key="item.id">
                        <td>
                            {{ item.applicantName }}<br />{{ item.email
                            }}<br />{{ item.jobTitle }}
                        </td>
                        <td>{{ item.organization.name }}</td>
                        <td>{{ item.affiliationEvidence }}</td>
                        <td>{{ item.state }}</td>
                        <td>
                            <template v-if="item.state === 'PENDING'"
                                ><button @click="approve(item.id)">
                                    Approve</button
                                ><button
                                    class="danger"
                                    @click="reject(item.id)"
                                >
                                    Reject
                                </button></template
                            ><span v-else>{{
                                item.rejectionReason || '—'
                            }}</span>
                        </td>
                    </tr>
                </tbody>
            </table>
        </section>
    </div>
</template>
<script setup>
import { onMounted, ref } from 'vue';
import {
    approveApplication,
    getApplications,
    rejectApplication,
} from '../api/admin.js';
import '../styles/admin.css';
const applications = ref([]);
const state = ref('');
const error = ref('');
const initialPassword = ref('');
async function load() {
    try {
        applications.value =
            (await getApplications(state.value)).applications || [];
    } catch (reason) {
        error.value = reason.message;
    }
}
async function approve(id) {
    try {
        const result = await approveApplication(id);
        initialPassword.value = result.initialPassword;
        await load();
    } catch (reason) {
        error.value = reason.message;
    }
}
async function reject(id) {
    const reason = window.prompt('Rejection reason');
    if (!reason) return;
    try {
        await rejectApplication(id, reason);
        await load();
    } catch (err) {
        error.value = err.message;
    }
}
onMounted(load);
</script>
<style scoped>
button {
    margin: 3px;
    padding: 6px 10px;
}
.danger {
    background: #b91c1c;
    color: white;
}
.password {
    padding: 12px;
    background: #ecfdf5;
    color: #065f46;
}
</style>
