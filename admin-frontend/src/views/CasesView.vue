<template>
    <AppLayout>
        <header class="page-heading">
            <div>
                <p class="eyebrow">把關懷接續下去</p>
                <h1>通報、查詢與轉介</h1>
                <p class="muted">整理關懷需求，預覽個案協作流程。</p>
            </div>
            <span class="badge amber">流程原型</span>
        </header>
        <div class="notice warm">
            <strong>草稿僅保留於目前分頁，重新整理或登出後清除</strong>
            <p>
                尚未串接正式通報、校安或轉介系統，也不會寄送資料。正式流程、必填欄位與受理單位仍待確認。
            </p>
        </div>
        <div class="case-grid">
            <section class="panel">
                <h2>建立個案草稿</h2>
                <p v-if="error" class="error" role="alert">
                    {{ error }}
                    <button class="secondary" @click="loadStudents">
                        重試
                    </button>
                </p>
                <form class="profile-form" @submit.prevent="save">
                    <label
                        >辦理類型<select v-model="form.type">
                            <option>通報</option>
                            <option>轉介</option>
                        </select></label
                    ><label
                        >學生代碼<select
                            v-model="form.student"
                            required
                            :disabled="loading"
                        >
                            <option value="">
                                {{ loading ? '載入學生中…' : '請選擇學生' }}
                            </option>
                            <option
                                v-for="user in users"
                                :key="studentId(user)"
                                :value="studentId(user)"
                            >
                                {{ studentId(user) }}
                            </option>
                        </select></label
                    ><label
                        >主旨<input
                            v-model="form.title"
                            required
                            maxlength="100"
                            placeholder="例如：討論後續支持資源" /></label
                    ><label
                        >預計受理單位<input
                            v-model="form.destination"
                            maxlength="100"
                            placeholder="例如：校內輔導室（待確認）" /></label
                    ><label
                        >待討論事項<textarea
                            v-model="form.note"
                            rows="4"
                            maxlength="2000"
                            placeholder="整理需要討論的支持方向，請勿填寫真實敏感內容。"
                        /></label
                    ><button :disabled="loading || !users.length">
                        暫存草稿（本分頁）
                    </button>
                    <p v-if="message" class="success" role="status">
                        {{ message }}
                    </p>
                </form>
            </section>
            <section class="panel">
                <div class="section-heading">
                    <h2>個案草稿查詢</h2>
                    <span class="count">{{ filtered.length }}</span>
                </div>
                <div class="filters">
                    <label class="search-field"
                        >搜尋草稿<input
                            v-model="search"
                            type="search"
                            placeholder="搜尋代碼、主旨或單位" /></label
                    ><label
                        >類型<select v-model="type">
                            <option value="">全部</option>
                            <option>通報</option>
                            <option>轉介</option>
                        </select></label
                    >
                </div>
                <div v-if="!filtered.length" class="empty">
                    <h3>
                        {{
                            drafts.length
                                ? '沒有符合條件的草稿'
                                : '目前沒有個案草稿'
                        }}
                    </h3>
                    <p>建立草稿後，可在這裡查詢並預覽內容。</p>
                </div>
                <details
                    v-for="draft in filtered"
                    :key="draft.id"
                    class="case-entry"
                >
                    <summary>
                        <span class="badge neutral">{{ draft.type }}草稿</span
                        ><strong>{{ draft.title }}</strong
                        ><small>{{ date(draft.createdAt, true) }}</small>
                    </summary>
                    <dl>
                        <dt>學生</dt>
                        <dd class="student-code">{{ draft.student }}</dd>
                        <dt>預計受理單位</dt>
                        <dd>{{ draft.destination || '尚未指定' }}</dd>
                        <dt>待討論事項</dt>
                        <dd class="diary-content">
                            {{ draft.note || '尚未填寫' }}
                        </dd>
                        <dt>辦理狀態</dt>
                        <dd>本分頁草稿 · 尚未送出</dd>
                    </dl>
                    <button class="quiet danger" @click="remove(draft.id)">
                        刪除此草稿
                    </button>
                </details>
                <div class="workflow-note">
                    <strong>預計的後續步驟</strong>
                    <p>
                        整理需求 → 確認學生意願與適用流程 → 正式送出 →
                        追蹤受理狀態
                    </p>
                    <p class="muted">以上僅為討論方向，尚未開放送出。</p>
                </div>
            </section>
        </div>
    </AppLayout>
</template>
<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import AppLayout from '../components/AppLayout.vue';
import { getUsers } from '../api/admin.js';
import { drafts } from '../state/cases.js';
import { date, studentId } from '../utils/presentation.js';
const route = useRoute(),
    users = ref([]),
    loading = ref(true),
    error = ref(''),
    message = ref(''),
    search = ref(''),
    type = ref('');
const form = reactive({
    type: '通報',
    student: '',
    title: '',
    destination: '',
    note: '',
});
const filtered = computed(() =>
    drafts.value.filter(
        (d) =>
            (!type.value || d.type === type.value) &&
            `${d.student} ${d.title} ${d.destination}`
                .toLowerCase()
                .includes(search.value.trim().toLowerCase())
    )
);
async function loadStudents() {
    loading.value = true;
    error.value = '';
    try {
        users.value = (await getUsers()).users || [];
        if (users.value.some((u) => studentId(u) === route.query.student))
            form.student = route.query.student;
    } catch (reason) {
        error.value = `無法取得學生名單。${reason.message}`;
    } finally {
        loading.value = false;
    }
}
function save() {
    if (
        !form.title.trim() ||
        !users.value.some((u) => studentId(u) === form.student)
    ) {
        error.value = '請選擇可存取的學生，並填寫主旨。';
        return;
    }
    error.value = '';
    drafts.value.unshift({
        ...form,
        title: form.title.trim(),
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
    });
    form.title = '';
    form.note = '';
    form.destination = '';
    search.value = '';
    type.value = '';
    message.value = '已暫存於本分頁，尚未通報或轉介。';
}
function remove(id) {
    drafts.value = drafts.value.filter((d) => d.id !== id);
    message.value = '';
}
onMounted(loadStudents);
</script>
