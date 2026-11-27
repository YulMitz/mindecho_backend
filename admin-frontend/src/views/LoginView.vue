<template>
    <main class="auth-page">
        <form class="card form" @submit.prevent="submit">
            <h1>教師輔導工作台</h1>
            <p class="muted">
                登入您的教師帳號，查看所屬機構的學生近況。新帳號需經管理人員審核。
            </p>
            <p v-if="route.query.deleted" class="success" role="status">
                您的帳號已刪除。感謝您使用 PsychEcho 心響。
            </p>
            <label
                >電子郵件<input
                    v-model="email"
                    type="email"
                    autocomplete="username"
                    required
            /></label>
            <label
                >密碼<input
                    v-model="password"
                    type="password"
                    autocomplete="current-password"
                    required
            /></label>
            <p v-if="error" class="error" role="alert">{{ error }}</p>
            <button :disabled="busy">
                {{ busy ? '登入中…' : '登入' }}
            </button>
            <RouterLink to="/apply">申請教師帳號</RouterLink>
        </form>
    </main>
</template>

<script setup>
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { login } from '../api/client.js';
const router = useRouter();
const route = useRoute();
const email = ref('');
const password = ref('');
const error = ref('');
const busy = ref(false);
async function submit() {
    busy.value = true;
    error.value = '';
    try {
        await login(email.value, password.value);
        router.push('/users');
    } catch (reason) {
        error.value = reason.message;
    } finally {
        busy.value = false;
    }
}
</script>
