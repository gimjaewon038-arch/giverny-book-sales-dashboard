# Giverny Book Sales Dashboard

지베르니 출판사 도서의 온라인 판매처 공개정보를 수집하고 관리하는 로컬/배포용 Node 대시보드입니다.

## Run

```bash
node server.js
```

기본 주소는 `http://localhost:4181` 입니다.

## Environment

```bash
PORT=4181
HOST=0.0.0.0
DATA_DIR=./data
```

Render에 배포할 때는 `DATA_DIR`을 persistent disk 경로로 지정하세요.
