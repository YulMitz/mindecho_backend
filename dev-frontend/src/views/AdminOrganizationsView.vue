<template>
    <div class="admin-page">
        <header class="admin-header">
            <h1>Organizations & assignments</h1>
            <div class="nav-links">
                <RouterLink to="/admin/applications">← Applications</RouterLink
                ><RouterLink to="/admin/audit-log">Audit log</RouterLink>
            </div>
        </header>
        <form class="admin-section row" @submit.prevent="create">
            <input v-model="draft.name" placeholder="Name" required /><input
                v-model="draft.type"
                placeholder="Type"
                required
            /><input
                v-model="draft.code"
                placeholder="Internal code"
                required
            /><button>Create</button>
        </form>
        <section class="admin-section">
            <p v-if="error" class="error-msg">{{ error }}</p>
            <table class="admin-table">
                <thead>
                    <tr>
                        <th>Name</th>
                        <th>Code</th>
                        <th>Join code</th>
                        <th>Users / staff</th>
                        <th></th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="org in organizations" :key="org.id">
                        <td>
                            {{ org.name }}
                            {{ org.isActive ? '' : '(inactive)' }}
                        </td>
                        <td>{{ org.code }}</td>
                        <td>
                            <code>{{ org.joinCode }}</code>
                        </td>
                        <td>
                            {{ org._count.users }} /
                            {{ org._count.staffAccounts }}
                        </td>
                        <td>
                            <button @click="rotate(org.id)">
                                Rotate join code
                            </button>
                        </td>
                    </tr>
                </tbody>
            </table>
        </section>
        <form class="admin-section row" @submit.prevent="assign">
            <input v-model="userId" placeholder="User ID" required /><select
                v-model="organizationId"
            >
                <option value="">Clear membership</option>
                <option
                    v-for="org in organizations"
                    :key="org.id"
                    :value="org.id"
                >
                    {{ org.name }}
                </option></select
            ><button>Apply assignment</button>
        </form>
        <section class="admin-section">
            <h2>Bulk assignments (max 100)</h2>
            <p class="muted">
                One JSON entry per line:
                {"userId":"...","organizationId":"..."}; use null to clear.
            </p>
            <textarea v-model="bulk" rows="7"></textarea
            ><button @click="assignBulk">Apply all or nothing</button>
        </section>
    </div>
</template>
<script setup>
import { onMounted, reactive, ref } from 'vue';
import {
    assignUserOrganization,
    bulkAssignUserOrganizations,
    createOrganization,
    getOrganizations,
    rotateJoinCode,
} from '../api/admin.js';
import '../styles/admin.css';
const organizations = ref([]);
const error = ref('');
const draft = reactive({ name: '', type: '', code: '' });
const userId = ref('');
const organizationId = ref('');
const bulk = ref('');
async function load() {
    try {
        organizations.value = (await getOrganizations()).organizations || [];
    } catch (reason) {
        error.value = reason.message;
    }
}
async function create() {
    try {
        await createOrganization(draft);
        Object.assign(draft, { name: '', type: '', code: '' });
        await load();
    } catch (reason) {
        error.value = reason.message;
    }
}
async function rotate(id) {
    try {
        await rotateJoinCode(id);
        await load();
    } catch (reason) {
        error.value = reason.message;
    }
}
async function assign() {
    try {
        await assignUserOrganization(
            userId.value,
            organizationId.value || null
        );
    } catch (reason) {
        error.value = reason.message;
    }
}
async function assignBulk() {
    try {
        const assignments = bulk.value
            .split('\n')
            .filter(Boolean)
            .map(JSON.parse);
        await bulkAssignUserOrganizations(assignments);
    } catch (reason) {
        error.value = reason.message;
    }
}
onMounted(load);
</script>
<style scoped>
.row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
}
.row input,
.row select {
    padding: 7px;
}
textarea {
    width: 100%;
    display: block;
    margin-bottom: 8px;
}
</style>
