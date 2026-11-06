<template>
    <AppLayout>
        <header class="page-heading">
            <div>
                <p class="eyebrow">從一位學生開始關心</p>
                <h1>個別學生查詢</h1>
                <p class="muted">
                    搜尋學生代碼，查看自評、心理量表與日記內容。
                </p>
            </div>
            <button class="secondary" :disabled="loading" @click="load">
                {{ loading ? '更新中…' : '更新資料' }}
            </button>
        </header>
        <p v-if="error" class="notice error" role="alert">
            無法取得學生資料，請稍後重試。{{ error }}
        </p>
        <div v-if="loading" class="skeleton" role="status">
            正在載入學生資料…
        </div>
        <template v-else-if="!error">
            <section class="panel student-panel">
                <div class="section-heading">
                    <h2>
                        學生名單
                        <span class="count">{{ filtered.length }}</span>
                    </h2>
                    <button v-if="hasFilters" class="quiet" @click="reset">
                        清除篩選
                    </button>
                </div>
                <div class="filters">
                    <label class="search-field"
                        >搜尋學生代碼<input
                            v-model="filters.search"
                            type="search"
                            placeholder="輸入完整或部分代碼" /></label
                    ><label
                        >帳號狀態<select v-model="filters.active">
                            <option value="">全部狀態</option>
                            <option value="active">啟用中</option>
                            <option value="inactive">已停用</option>
                        </select></label
                    ><label
                        >最後登入<select v-model="filters.activity">
                            <option value="">全部時間</option>
                            <option
                                v-for="g in groups"
                                :key="g.key"
                                :value="g.key"
                            >
                                {{ g.label }}
                            </option>
                        </select></label
                    ><label
                        >排序方式<select v-model="filters.sort">
                            <option value="recent">最近登入優先</option>
                            <option value="oldest">較久未登入優先</option>
                            <option value="code">學生代碼</option>
                        </select></label
                    >
                </div>
                <p class="result-count" aria-live="polite">
                    共 {{ filtered.length }} 位學生<span v-if="hasFilters"
                        >符合篩選</span
                    >
                </p>
                <div v-if="!filtered.length" class="empty">
                    <h3>
                        {{
                            users.length
                                ? '沒有符合條件的學生'
                                : '目前尚未有學生加入'
                        }}
                    </h3>
                    <p>
                        {{
                            users.length
                                ? '試著縮短搜尋代碼，或清除篩選條件。'
                                : '學生加入所屬機構後，會在這裡顯示。'
                        }}
                    </p>
                    <button
                        v-if="users.length"
                        class="secondary"
                        @click="reset"
                    >
                        清除篩選
                    </button>
                </div>
                <div v-else class="table-wrap">
                    <table>
                        <thead>
                            <tr>
                                <th scope="col">學生代碼</th>
                                <th scope="col">帳號狀態</th>
                                <th scope="col">最後登入（台北時間）</th>
                                <th scope="col">資料與紀錄</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr
                                v-for="user in pageUsers"
                                :key="studentId(user)"
                            >
                                <td>
                                    <div class="student-identity">
                                        <span
                                            class="student-avatar"
                                            aria-hidden="true"
                                            >生</span
                                        ><span class="student-code">{{
                                            studentId(user)
                                        }}</span>
                                    </div>
                                </td>
                                <td>
                                    <span
                                        class="badge"
                                        :class="
                                            user.isActive ? 'green' : 'neutral'
                                        "
                                        >{{
                                            user.isActive ? '啟用中' : '已停用'
                                        }}</span
                                    >
                                </td>
                                <td>{{ date(user.lastLoginAt, true) }}</td>
                                <td>
                                    <RouterLink
                                        class="table-link"
                                        :to="`/users/${encodeURIComponent(studentId(user))}/metrics`"
                                        >查看近況與日記
                                        <span aria-hidden="true"
                                            >↗</span
                                        ></RouterLink
                                    >
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <div v-if="filtered.length" class="pagination">
                    <span>第 {{ page }} / {{ pages }} 頁 · 每頁 10 位</span>
                    <div>
                        <button
                            class="secondary"
                            :disabled="page === 1"
                            @click="page--"
                        >
                            上一頁</button
                        ><button
                            class="secondary"
                            :disabled="page >= pages"
                            @click="page++"
                        >
                            下一頁
                        </button>
                    </div>
                </div>
            </section>
        </template>
    </AppLayout>
</template>
<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import AppLayout from '../components/AppLayout.vue';
import { getUsers } from '../api/admin.js';
import { date, filterStudents, studentId } from '../utils/presentation.js';
const users = ref([]),
    loading = ref(true),
    error = ref(''),
    page = ref(1),
    now = ref(Date.now());
const route = useRoute();
const filters = reactive({
    search: '',
    active: '',
    activity: '',
    sort: 'recent',
});
const groups = [
    { key: 'week', label: '近 7 日' },
    { key: 'month', label: '8–30 日前' },
    { key: 'older', label: '超過 30 日' },
    { key: 'never', label: '尚無登入紀錄' },
    { key: 'unknown', label: '時間待確認' },
];
const filtered = computed(() =>
    filterStudents(users.value, filters, now.value)
);
const pages = computed(() =>
    Math.max(1, Math.ceil(filtered.value.length / 10))
);
const pageUsers = computed(() =>
    filtered.value.slice((page.value - 1) * 10, page.value * 10)
);
const hasFilters = computed(
    () => filters.search || filters.active || filters.activity
);
watch(filters, () => {
    page.value = 1;
});
function reset() {
    Object.assign(filters, {
        search: '',
        active: '',
        activity: '',
        sort: 'recent',
    });
}
async function load() {
    loading.value = true;
    error.value = '';
    page.value = 1;
    try {
        users.value = (await getUsers()).users || [];
        now.value = Date.now();
    } catch (reason) {
        error.value = reason.message;
        users.value = [];
    } finally {
        loading.value = false;
    }
}
watch(
    () => route.query.activity,
    (activity) => {
        filters.activity = groups.some((group) => group.key === activity)
            ? activity
            : '';
    },
    { immediate: true }
);
onMounted(load);
</script>
