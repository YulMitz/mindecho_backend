<template>
    <AppLayout>
        <header class="page-heading">
            <div>
                <p class="eyebrow">陪伴，從看見開始</p>
                <h1>學生關懷總覽</h1>
                <p class="muted">
                    了解學生近況，從一份自評、一篇日記開始關心。
                </p>
            </div>
            <div class="form-actions">
                <button class="secondary" :disabled="loading" @click="load">
                    {{ loading ? '更新中…' : '更新資料' }}
                </button>
            </div>
        </header>
        <p v-if="error" class="notice error" role="alert">
            無法取得學生資料，請稍後重試。{{ error }}
        </p>
        <div v-if="loading" class="skeleton" role="status">
            正在載入學生資料…
        </div>
        <template v-else-if="!error">
            <section class="stat-strip" aria-label="機構學生概況">
                <div>
                    <span>機構學生</span
                    ><strong>{{ users.length }}<small> 位</small></strong>
                </div>
                <div>
                    <span
                        >近 7 日登入
                        <HelpTip
                            label="近 7 日登入"
                            text="依最後登入時間統計。登入頻率反映使用情況，不代表學生的心理健康狀態。" /></span
                    ><strong>{{ count('week') }}<small> 位</small></strong>
                </div>
                <div>
                    <span>啟用中帳號</span
                    ><strong
                        >{{ users.filter((u) => u.isActive).length
                        }}<small> 位</small></strong
                    >
                </div>
                <div class="stat-note">
                    <span>關懷提醒</span
                    ><strong class="status-title">尚未啟用</strong
                    ><RouterLink to="/notifications"
                        >查看規則與通知規劃 →</RouterLink
                    >
                </div>
            </section>
            <CohortOverview />
            <div class="overview-grid">
                <section class="panel">
                    <div class="section-heading">
                        <h2>學生使用近況</h2>
                        <HelpTip
                            label="使用近況圖表"
                            text="每位學生只計入一個區間。點選長條會開啟個別學生查詢，並套用對應的登入時間篩選；這張圖只能說明登入分布，不能作為風險判定。"
                        />
                    </div>
                    <p class="muted">點選區間，前往個別學生查詢。</p>
                    <div class="activity-bars">
                        <button
                            v-for="group in groups"
                            :key="group.key"
                            class="bar-row"
                            @click="
                                router.push({
                                    path: '/students',
                                    query: { activity: group.key },
                                })
                            "
                        >
                            <span>{{ group.label }}</span
                            ><span class="bar-track"
                                ><span
                                    :style="{
                                        width: `${users.length ? (count(group.key) / users.length) * 100 : 0}%`,
                                    }"
                                ></span></span
                            ><strong
                                >{{ count(group.key)
                                }}<small> 位</small></strong
                            >
                        </button>
                    </div>
                </section>
                <aside class="care-note">
                    <span class="note-index">關懷小提醒</span>
                    <h2>數據是對話的起點</h2>
                    <p>
                        當學生的自評出現變化，先看看前後的紀錄，再聽聽學生怎麼說。
                    </p>
                    <p>
                        量表與日記能協助理解近況，仍需由老師結合實際互動判斷。
                    </p>
                    <div class="note-foot">
                        學生以代碼顯示，保護基本身分資料。
                    </div>
                </aside>
            </div>
        </template>
    </AppLayout>
</template>
<script setup>
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import AppLayout from '../components/AppLayout.vue';
import HelpTip from '../components/HelpTip.vue';
import CohortOverview from '../components/CohortOverview.vue';
import { getUsers } from '../api/admin.js';
import { activityGroup } from '../utils/presentation.js';
const router = useRouter();
const users = ref([]),
    loading = ref(true),
    error = ref(''),
    now = ref(Date.now());
const groups = [
    { key: 'week', label: '近 7 日' },
    { key: 'month', label: '8–30 日前' },
    { key: 'older', label: '超過 30 日' },
    { key: 'never', label: '尚無登入紀錄' },
    { key: 'unknown', label: '時間待確認' },
];
const count = (group) =>
    users.value.filter(
        (user) => activityGroup(user.lastLoginAt, now.value) === group
    ).length;
async function load() {
    loading.value = true;
    error.value = '';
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
onMounted(load);
</script>
