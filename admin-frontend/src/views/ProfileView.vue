<template>
    <AppLayout>
        <header class="page-heading">
            <div>
                <h1>我的資料</h1>
                <p class="muted">維護您的姓名與職稱，讓協作資訊保持正確。</p>
            </div>
        </header>
        <p v-if="error" class="notice error" role="alert">
            {{ error }}
            <button v-if="!profile" class="secondary" @click="load">
                重新載入
            </button>
        </p>
        <div v-if="loading" class="skeleton" role="status">
            正在載入個人資料…
        </div>
        <div v-else-if="profile" class="profile-grid">
            <section class="panel">
                <h2>基本資料</h2>
                <form class="profile-form" @submit.prevent="save">
                    <label
                        >姓名<input
                            v-model="name"
                            autocomplete="name"
                            required
                            maxlength="100" /></label
                    ><label
                        >職稱<input
                            v-model="jobTitle"
                            autocomplete="organization-title"
                            required
                            maxlength="100" /></label
                    ><label
                        >登入電子郵件<input
                            :value="profile.email"
                            type="email"
                            readonly /></label
                    ><label
                        >所屬機構<input
                            :value="profile.organizationName"
                            readonly
                    /></label>
                    <p class="muted">
                        如需更換登入信箱或所屬機構，請聯絡系統管理人員。
                    </p>
                    <p v-if="message" role="status" class="success">
                        {{ message }}
                    </p>
                    <div class="form-actions">
                        <button :disabled="saving || !dirty">
                            {{ saving ? '儲存中…' : '儲存變更' }}</button
                        ><button
                            type="button"
                            class="secondary"
                            :disabled="saving || !dirty"
                            @click="reset"
                        >
                            取消變更
                        </button>
                    </div>
                </form>
            </section>
            <aside class="care-note">
                <span class="note-index">您的輔導帳號</span>
                <h2>{{ profile.name }}</h2>
                <p>{{ profile.jobTitle }} · {{ profile.organizationName }}</p>
                <div class="note-foot">
                    此頁更新的是您的教師帳號。學生仍以代碼顯示於工作台。
                </div>
            </aside>
        </div>
    </AppLayout>
</template>
<script setup>
import { computed, onMounted, ref } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import AppLayout from '../components/AppLayout.vue';
import { hasSession } from '../api/client.js';
import { getProfile, updateProfile } from '../api/admin.js';
const profile = ref(null),
    name = ref(''),
    jobTitle = ref(''),
    error = ref(''),
    message = ref(''),
    loading = ref(true),
    saving = ref(false);
const dirty = computed(
    () =>
        profile.value &&
        (name.value !== profile.value.name ||
            jobTitle.value !== profile.value.jobTitle)
);
function reset() {
    name.value = profile.value.name;
    jobTitle.value = profile.value.jobTitle;
    message.value = '';
}
async function load() {
    loading.value = true;
    error.value = '';
    try {
        profile.value = (await getProfile()).profile;
        reset();
    } catch (reason) {
        error.value = `無法載入個人資料。${reason.message}`;
    } finally {
        loading.value = false;
    }
}
async function save() {
    error.value = '';
    message.value = '';
    if (!name.value.trim() || !jobTitle.value.trim()) {
        error.value = '請填寫姓名與職稱。';
        return;
    }
    saving.value = true;
    try {
        profile.value = (
            await updateProfile({
                name: name.value.trim(),
                jobTitle: jobTitle.value.trim(),
            })
        ).profile;
        reset();
        message.value = '個人資料已儲存。';
    } catch (reason) {
        error.value = `儲存失敗，您的修改仍保留在表單。${reason.message}`;
    } finally {
        saving.value = false;
    }
}
onBeforeRouteLeave(() => {
    if (hasSession() && dirty.value)
        return window.confirm('個人資料尚未儲存，確定離開？');
});
onMounted(load);
</script>
