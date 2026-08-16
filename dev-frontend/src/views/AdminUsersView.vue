<template>
    <div class="admin-page">
        <header class="admin-header">
            <h1>Users</h1>
            <div class="nav-links">
                <RouterLink to="/main">← Main</RouterLink>
                <RouterLink to="/admin/llm">LLM Stats</RouterLink>
            </div>
        </header>

        <div class="admin-section">
            <p v-if="loading" class="muted">Loading…</p>
            <p v-else-if="error" class="error-msg">{{ error }}</p>
            <p v-else-if="!users.length" class="muted">No users.</p>

            <div v-else>
                <p v-if="exportError" class="error-msg">{{ exportError }}</p>
                <div class="export-toolbar">
                    <label>
                        <input
                            type="checkbox"
                            :checked="allSelected"
                            @change="toggleAll"
                        />
                        Select all users
                    </label>
                    <button
                        class="export-button"
                        type="button"
                        :disabled="!selectedCount || exporting"
                        @click="exportSelected"
                    >
                        {{
                            exporting
                                ? 'Preparing workbook…'
                                : `下載選取使用者 (${selectedCount})`
                        }}
                    </button>
                </div>

                <table class="admin-table">
                    <thead>
                        <tr>
                            <th class="selection-cell">Export</th>
                            <th @click="sortBy('name')">
                                Name {{ sortIndicator('name') }}
                            </th>
                            <th @click="sortBy('email')">
                                Email {{ sortIndicator('email') }}
                            </th>
                            <th @click="sortBy('userId')">
                                UserId {{ sortIndicator('userId') }}
                            </th>
                            <th @click="sortBy('lastLoginAt')">
                                Last Login {{ sortIndicator('lastLoginAt') }}
                            </th>
                            <th @click="sortBy('sessionCount')">
                                Sessions {{ sortIndicator('sessionCount') }}
                            </th>
                            <th @click="sortBy('messageCount')">
                                Messages {{ sortIndicator('messageCount') }}
                            </th>
                            <th @click="sortBy('lastMessageAt')">
                                Last Message
                                {{ sortIndicator('lastMessageAt') }}
                            </th>
                            <th @click="sortBy('dataAnalysisConsent')">
                                Consent
                                {{ sortIndicator('dataAnalysisConsent') }}
                            </th>
                            <th @click="sortBy('isActive')">
                                Active {{ sortIndicator('isActive') }}
                            </th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr
                            v-for="u in sortedUsers"
                            :key="u.id"
                            @click="openChats(u)"
                        >
                            <td class="selection-cell">
                                <input
                                    type="checkbox"
                                    :disabled="!u.userId"
                                    :checked="selectedUserIds.has(u.userId)"
                                    @click.stop
                                    @change="toggleUser(u.userId, $event)"
                                />
                            </td>
                            <td>{{ u.name || '—' }}</td>
                            <td>{{ u.email }}</td>
                            <td>{{ u.userId || '—' }}</td>
                            <td>{{ fmtDate(u.lastLoginAt) }}</td>
                            <td>{{ u.sessionCount }}</td>
                            <td>{{ u.messageCount }}</td>
                            <td>{{ fmtDate(u.lastMessageAt) }}</td>
                            <td>{{ u.dataAnalysisConsent ? '✓' : '—' }}</td>
                            <td>{{ u.isActive ? '✓' : '—' }}</td>
                            <td class="user-actions">
                                <RouterLink
                                    :to="`/admin/users/${encodeURIComponent(u.userId)}/chats`"
                                    @click.stop
                                    >Chats</RouterLink
                                >
                                <RouterLink
                                    :to="`/admin/users/${encodeURIComponent(u.userId)}/metrics`"
                                    @click.stop
                                    >Metrics</RouterLink
                                >
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>
    </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { downloadMetricsBatch, getUsers } from '../api/admin.js';
import '../styles/admin.css';

const router = useRouter();
const users = ref([]);
const loading = ref(true);
const error = ref('');
const exportError = ref('');
const exporting = ref(false);
const selectedUserIds = ref(new Set());
const sortKey = ref(null);
const sortDir = ref('asc');

const selectedCount = computed(() => selectedUserIds.value.size);
const allSelected = computed(() => {
    const userIds = users.value.map((user) => user.userId).filter(Boolean);
    return (
        userIds.length > 0 &&
        userIds.every((userId) => selectedUserIds.value.has(userId))
    );
});

onMounted(async () => {
    try {
        const data = await getUsers();
        users.value = data.users || [];
    } catch (err) {
        const msg = err.message || '';
        error.value = /admin only|Forbidden/i.test(msg)
            ? 'Your account is not in the admin allowlist. Ask an operator to add your userId to ADMIN_USERNAMES.'
            : msg || 'Failed to load users.';
    } finally {
        loading.value = false;
    }
});

function sortBy(key) {
    if (sortKey.value === key) {
        sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc';
    } else {
        sortKey.value = key;
        sortDir.value = 'asc';
    }
}

function sortIndicator(key) {
    if (sortKey.value !== key) return '';
    return sortDir.value === 'asc' ? '▲' : '▼';
}

const sortedUsers = computed(() => {
    if (!sortKey.value) return users.value;
    const arr = [...users.value];
    const k = sortKey.value;
    const dir = sortDir.value === 'asc' ? 1 : -1;
    arr.sort((a, b) => {
        const av = a[k];
        const bv = b[k];
        if (av == null && bv == null) return 0;
        if (av == null) return 1;
        if (bv == null) return -1;
        if (av < bv) return -1 * dir;
        if (av > bv) return 1 * dir;
        return 0;
    });
    return arr;
});

function fmtDate(d) {
    if (!d) return '—';
    return new Date(d).toLocaleString();
}

function openChats(u) {
    if (!u.userId) return;
    router.push(`/admin/users/${encodeURIComponent(u.userId)}/chats`);
}

function toggleUser(userId, event) {
    if (!userId) return;
    const next = new Set(selectedUserIds.value);
    if (event.target.checked) next.add(userId);
    else next.delete(userId);
    selectedUserIds.value = next;
}

function toggleAll(event) {
    selectedUserIds.value = event.target.checked
        ? new Set(users.value.map((user) => user.userId).filter(Boolean))
        : new Set();
}

async function exportSelected() {
    exporting.value = true;
    exportError.value = '';
    try {
        await downloadMetricsBatch([...selectedUserIds.value]);
    } catch (err) {
        exportError.value = err.message || 'Failed to export selected users.';
    } finally {
        exporting.value = false;
    }
}
</script>

<style scoped>
.user-actions {
    display: flex;
    gap: 8px;
}

.user-actions a {
    color: #4f46e5;
    text-decoration: none;
}

.export-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 12px;
}

.export-button {
    border: 0;
    border-radius: 6px;
    padding: 8px 14px;
    color: white;
    background: #047857;
    cursor: pointer;
}

.export-button:disabled {
    cursor: not-allowed;
    opacity: 0.55;
}

.selection-cell {
    text-align: center;
}
</style>
