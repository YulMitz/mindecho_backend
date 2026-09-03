<template>
    <main class="page">
        <header>
            <div>
                <h1>Assigned users</h1>
                <p class="muted">
                    Only pseudonymous users in your organization are shown.
                </p>
            </div>
            <button class="secondary" @click="logout">Sign out</button>
        </header>
        <p v-if="error" class="error">{{ error }}</p>
        <section class="card">
            <p v-if="loading">Loading…</p>
            <p v-else-if="!users.length" class="muted">
                No users are assigned to your organization.
            </p>
            <table v-else>
                <thead>
                    <tr>
                        <th>Pseudonym</th>
                        <th>Active</th>
                        <th>Last login</th>
                        <th></th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="user in users" :key="user.pseudonym">
                        <td>{{ user.pseudonym }}</td>
                        <td>{{ user.isActive ? 'Yes' : 'No' }}</td>
                        <td>{{ date(user.lastLoginAt) }}</td>
                        <td>
                            <RouterLink
                                :to="`/users/${encodeURIComponent(user.userId || user.pseudonym)}/metrics`"
                                >Metrics</RouterLink
                            >
                        </td>
                    </tr>
                </tbody>
            </table>
        </section>
    </main>
</template>
<script setup>
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { clearSession } from '../api/client.js';
import { getUsers } from '../api/admin.js';
const router = useRouter();
const users = ref([]);
const loading = ref(true);
const error = ref('');
onMounted(async () => {
    try {
        users.value = (await getUsers()).users || [];
    } catch (reason) {
        error.value = reason.message;
    } finally {
        loading.value = false;
    }
});
const date = (value) => (value ? new Date(value).toLocaleString() : '—');
function logout() {
    clearSession();
    router.push('/login');
}
</script>
