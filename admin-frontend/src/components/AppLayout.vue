<template>
    <a class="skip-link" href="#main-content" @click.prevent="focusMain"
        >跳到主要內容</a
    >
    <div class="app-shell">
        <header class="app-header">
            <RouterLink class="brand" to="/users"
                ><span class="brand-mark" aria-hidden="true"
                    ><i></i><i></i><i></i></span
                ><span>PsychEcho 心響<small>教師輔導工作台</small></span></RouterLink
            >
            <div class="header-right">
                <span class="desktop-only muted">每一份心情，都值得被理解</span
                ><button class="quiet" @click="logout">登出</button>
            </div>
        </header>
        <nav class="main-nav" aria-label="主要導覽">
            <RouterLink
                to="/students"
                :class="{ active: route.path.startsWith('/users/') }"
                :aria-current="
                    route.path === '/students' ||
                    route.path.startsWith('/users/')
                        ? 'page'
                        : undefined
                "
                >個別學生查詢</RouterLink
            >
            <RouterLink to="/users">學生總覽</RouterLink>
            <RouterLink to="/notifications"
                >關懷提醒 <span class="nav-note">待啟用</span></RouterLink
            >
            <RouterLink to="/cases"
                >通報與轉介 <span class="nav-note">原型</span></RouterLink
            >
            <RouterLink to="/profile">我的資料</RouterLink>
        </nav>
        <main id="main-content" class="workspace" tabindex="-1"><slot /></main>
        <footer class="app-footer">
            <span>PsychEcho 心響 · 用理解陪伴每一步</span
            ><span>僅顯示您所屬機構可存取的資料</span>
        </footer>
    </div>
</template>
<script setup>
import { useRoute, useRouter } from 'vue-router';
import {
    clearSession,
    publicRequest,
    REFRESH_TOKEN_KEY,
} from '../api/client.js';
import { clearDrafts } from '../state/cases.js';
const router = useRouter(),
    route = useRoute();
function focusMain() {
    document.getElementById('main-content')?.focus();
}
async function logout() {
    const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY);
    clearSession();
    clearDrafts();
    router.replace('/login');
    try {
        await publicRequest('/staff-auth/logout', {
            method: 'POST',
            body: JSON.stringify({ refreshToken }),
        });
    } catch {
        /* Local session is already cleared. */
    }
}
</script>
